// ==========================================
// Pasarela de pagos de cada conjunto (ePayco)
// ==========================================
// El administrador conecta la cuenta de ePayco del conjunto pegando sus llaves.
// Los propietarios pagan la administración con PSE o tarjeta y la plata llega
// directo a la cuenta del conjunto: Gopase no la recibe ni la toca.
//
// RTDB:
//   pasarelasConjunto/{conjuntoKey}  -> RegistroPasarela (llaves privadas cifradas)
//   pasarelasCobros/{invoice}        -> cobro en curso (usuario, pagos, monto, estado)
//   pasarelasRefs/{ref}              -> referencia de ePayco ya usada (una sola vez)
//
// Flujo de pago:
//   1. POST /pasarelas/pago/sesion: valida los meses, crea la sesión de Smart
//      Checkout con las llaves DEL CONJUNTO y registra los meses "Procesando".
//   2. El frontend abre el checkout. Al responder, llama /pasarelas/pago/confirmar.
//   3. Respaldo: ePayco llama /pasarelas/epayco/webhook/{conjuntoKey} (firmado).
//   4. Ambos caminos verifican la referencia con la API de ePayco y marcan los
//      meses como Confirmado (o Rechazado, para liberarlos).
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { AppConfigService } from '../billing/app-config.service';
import { cifradoDisponible, cifrar, descifrar } from './pasarela-crypto';
import {
  CobroPendiente, LlavesEpayco, ModoPasarela, PROVEEDORES_DISPONIBLES, RegistroPasarela, TxEpayco,
  decidirPago, estadoParaAdmin, estadoPublico, firmaEpaycoValida, normalizarLlavesEpayco, safeKey,
  ultimos4, validarLlavesEpayco,
} from './pasarelas.rules';

const APIFY_BASE = 'https://apify.epayco.co';
const NODO = 'pasarelasConjunto';
const COBROS = 'pasarelasCobros';
const REFS = 'pasarelasRefs';

interface Cobro extends CobroPendiente {
  usuario: string;
  pagoIds: string[];
  /** cancelado: se cerró sin pagar; los meses se liberaron (si luego llega el pago, se vuelven a crear). */
  estado: 'procesando' | 'confirmado' | 'rechazado' | 'cancelado';
  creadoEn: string;
  ref?: string;
  /** Para volver a crear los meses si el pago llega después de cancelar. */
  periodos: Array<{ mes: string; anio: number }>;
  cuota: number;
  conjuntoNombre: string;
  conjuntoId: string;
  pagadoPor?: { usuario: string; nombre: string; rol: string } | null;
}

/** Horas que un cobro puede seguir "Procesando" sin respuesta antes de liberar los meses. */
const HORAS_VENCE = 6;

export interface CheckPrueba {
  id: string;
  ok: boolean;
  titulo: string;
  detalle: string;
}

@Injectable()
export class PasarelasService {
  private readonly logger = new Logger(PasarelasService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly appConfig: AppConfigService,
    private readonly config: ConfigService,
  ) {}

  private secreto(): string {
    return String(this.config.get<string>('PASARELAS_SECRET_KEY', '') || '');
  }

  private db() {
    return this.firebase.db();
  }

  // ---------------------------------------------------------------------------
  // Conjunto y registro
  // ---------------------------------------------------------------------------

  /** Resuelve el conjunto (por id o nombre) a su key estable en RTDB. */
  async conjuntoDe(conjunto: string): Promise<{ key: string; id: string; nombre: string } | null> {
    const objetivo = String(conjunto ?? '').trim().toLowerCase();
    if (!objetivo || !this.firebase.isEnabled()) return null;
    const lista = await this.firebase.liveValues<any>('mirror/conjuntos');
    const c = lista.find(
      (x) => String(x?.id ?? '').trim().toLowerCase() === objetivo || String(x?.nombre ?? '').trim().toLowerCase() === objetivo,
    );
    if (!c) return null;
    const id = String(c.id ?? '').trim();
    const nombre = String(c.nombre ?? '').trim();
    return { key: safeKey(id || nombre), id, nombre };
  }

  private async registro(key: string): Promise<RegistroPasarela | null> {
    const snap = await this.db().ref(`${NODO}/${key}`).get();
    return snap.exists() ? (snap.val() as RegistroPasarela) : null;
  }

  private llavesDe(r: RegistroPasarela): LlavesEpayco {
    const s = JSON.parse(descifrar(String(r.secretos || ''), this.secreto()));
    return { customerId: String(r.customerId || ''), publicKey: String(r.publicKey || ''), privateKey: String(s.privateKey || ''), pKey: String(s.pKey || '') };
  }

  private async anotar(key: string, accion: string, por: string) {
    await this.db().ref(`${NODO}/${key}/historial`).push({ accion, por: por || 'sistema', at: new Date().toISOString() });
  }

  // ---------------------------------------------------------------------------
  // Administrador: ver, probar, conectar, desconectar
  // ---------------------------------------------------------------------------

  async estadoAdmin(conjunto: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    const r = await this.registro(c.key);
    const base = (await this.appConfig.getEpaycoConfig()).webhookBase;
    return {
      success: true,
      data: {
        ...estadoParaAdmin(r),
        disponibles: PROVEEDORES_DISPONIBLES,
        cifradoListo: cifradoDisponible(this.secreto()),
        confirmacionAutomatica: !!base,
      },
    };
  }

  async estadoPublico(conjunto: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: true, data: { activa: false, proveedor: null } };
    return { success: true, data: estadoPublico(await this.registro(c.key)) };
  }

  /** Inicia sesión en la API de ePayco con las llaves. No cobra nada. */
  private async loginApify(publicKey: string, privateKey: string): Promise<string> {
    const cred = Buffer.from(`${publicKey}:${privateKey}`).toString('base64');
    const res = await fetch(`${APIFY_BASE}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${cred}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw Object.assign(new Error(`ePayco login (${res.status}): ${body.slice(0, 160)}`), { status: res.status });
    }
    const data: any = await res.json().catch(() => ({}));
    const token = data?.token || data?.data?.token;
    if (!token) throw new Error('ePayco no devolvió el token de sesión.');
    return String(token);
  }

  /**
   * Prueba las llaves: formato + inicio de sesión en ePayco. Devuelve la lista
   * de revisiones que ve el administrador. Si no envía llaves, prueba las guardadas.
   */
  async probar(conjunto: string, raw: any): Promise<{ success: boolean; checks: CheckPrueba[]; errores?: Record<string, string>; message?: string }> {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, checks: [], message: 'No encontramos el conjunto.' };

    let llaves = normalizarLlavesEpayco(raw);
    const vacias = !llaves.customerId && !llaves.publicKey && !llaves.privateKey && !llaves.pKey;
    if (vacias) {
      const r = await this.registro(c.key);
      if (!r?.activa || !r.secretos) return { success: false, checks: [], message: 'No hay una pasarela conectada para probar.' };
      try {
        llaves = this.llavesDe(r);
      } catch (e: any) {
        return { success: false, checks: [], message: 'No pudimos leer las llaves guardadas. Vuelve a pegarlas.' };
      }
    }

    const v = validarLlavesEpayco(llaves);
    if (!v.ok) {
      return { success: false, checks: [], errores: v.errores as Record<string, string>, message: 'Revisa las llaves marcadas.' };
    }

    const checks: CheckPrueba[] = [];
    try {
      await this.loginApify(llaves.publicKey, llaves.privateKey);
      checks.push({ id: 'llaves', ok: true, titulo: 'Llaves válidas', detalle: 'ePayco reconoció la llave pública y la privada.' });
    } catch (e: any) {
      const status = Number(e?.status || 0);
      this.logger.warn(`[pasarelas] prueba ${c.key} falló: ${String(e?.message).slice(0, 160)}`);
      checks.push({
        id: 'llaves',
        ok: false,
        titulo: 'Llaves no aceptadas',
        detalle: status === 401 || status === 403
          ? 'ePayco no aceptó la llave pública o la privada. Cópialas de nuevo desde Llaves secretas.'
          : 'No pudimos comunicarnos con ePayco. Intenta de nuevo en un momento.',
      });
      return { success: false, checks, message: checks[0].detalle };
    }
    checks.push({ id: 'firma', ok: true, titulo: 'Llave de firma lista', detalle: 'Con el ID de cliente y la P_KEY validamos que cada aviso de pago venga de ePayco.' });
    const base = (await this.appConfig.getEpaycoConfig()).webhookBase;
    checks.push({
      id: 'confirmacion',
      ok: true,
      titulo: 'Confirmación automática de pagos',
      detalle: base
        ? 'Cuando un pago se apruebe, Gopase lo marca como pagado y el propietario queda al día.'
        : 'Gopase confirma el pago apenas el propietario termina en ePayco.',
    });
    if (vacias) await this.db().ref(`${NODO}/${c.key}/probadaEn`).set(new Date().toISOString());
    return { success: true, checks };
  }

  async conectar(conjunto: string, raw: any, por: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    if (!cifradoDisponible(this.secreto())) {
      return { success: false, message: 'El servidor aún no tiene configurado el cifrado de llaves. Escríbenos a soporte.' };
    }
    const proveedor = String(raw?.proveedor || 'epayco');
    if (!PROVEEDORES_DISPONIBLES.includes(proveedor as any)) {
      return { success: false, message: 'Esa pasarela todavía no está disponible. Por ahora puedes conectar ePayco.' };
    }
    const modo: ModoPasarela = raw?.modo === 'test' ? 'test' : 'prod';
    const llaves = normalizarLlavesEpayco(raw);
    const prueba = await this.probar(conjunto, llaves);
    if (!prueba.success) return { success: false, errores: prueba.errores, checks: prueba.checks, message: prueba.message };

    const ahora = new Date().toISOString();
    const registro: RegistroPasarela = {
      proveedor: 'epayco',
      modo,
      activa: true,
      customerId: llaves.customerId,
      publicKey: llaves.publicKey,
      secretos: cifrar(JSON.stringify({ privateKey: llaves.privateKey, pKey: llaves.pKey }), this.secreto()),
      ultimos4: { privateKey: ultimos4(llaves.privateKey), pKey: ultimos4(llaves.pKey) },
      conectadaPor: por,
      conectadaEn: ahora,
      probadaEn: ahora,
    };
    // update (no set) para conservar el historial.
    await this.db().ref(`${NODO}/${c.key}`).update(registro as any);
    await this.anotar(c.key, modo === 'test' ? 'Conectada en modo pruebas' : 'Conectada', por);
    this.logger.log(`[pasarelas] ${c.key} conectó ePayco (${modo}) por ${por}.`);
    return { success: true, checks: prueba.checks, data: (await this.estadoAdmin(conjunto)).data };
  }

  async desconectar(conjunto: string, por: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    await this.db().ref(`${NODO}/${c.key}`).update({
      activa: false, secretos: null, ultimos4: null, publicKey: null, customerId: null,
    });
    await this.anotar(c.key, 'Desconectada', por);
    this.logger.log(`[pasarelas] ${c.key} desconectó la pasarela (por ${por}).`);
    return { success: true, data: (await this.estadoAdmin(conjunto)).data };
  }

  // ---------------------------------------------------------------------------
  // Propietario: crear el cobro
  // ---------------------------------------------------------------------------

  async crearSesion(opts: {
    usuario: string;
    periodos: Array<{ mes: string; anio: number }>;
    pagadoPor?: { usuario: string; nombre: string; rol: string } | null;
    email?: string;
    nombre?: string;
    telefono?: string;
  }) {
    const perfil: any = await this.payments.usuarioDe(opts.usuario).catch(() => undefined);
    const conjunto = String(perfil?.conjunto || perfil?.conjuntoId || '');
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto de esta cuenta.' };
    const r = await this.registro(c.key);
    if (!estadoPublico(r).activa) return { success: false, message: 'El conjunto no tiene pagos en línea activos.' };

    const v = await this.payments.validarPeriodos(opts.usuario, opts.periodos || []);
    if (!v.ok) return { success: false, message: v.message };
    const { cuota } = await this.payments.getPayableMonths(opts.usuario);
    if (!cuota || cuota <= 0) return { success: false, message: 'El conjunto no tiene configurada la cuota de administración.' };
    const monto = Math.round(cuota * v.periodos.length);

    let llaves: LlavesEpayco;
    try {
      llaves = this.llavesDe(r!);
    } catch {
      return { success: false, message: 'La pasarela del conjunto necesita volver a conectarse. Avísale a la administración.' };
    }

    const invoice = `GP${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
    const meses = v.periodos.map((p) => `${p.mes} ${p.anio}`);
    const base = (await this.appConfig.getEpaycoConfig()).webhookBase;

    let sessionId = '';
    try {
      const token = await this.loginApify(llaves.publicKey, llaves.privateKey);
      const payload: Record<string, any> = {
        checkout_version: '2',
        name: `Administración ${c.nombre || conjunto}`,
        currency: 'COP',
        amount: monto,
        description: `Administración ${meses.join(', ')} · ${opts.usuario}`.slice(0, 250),
        lang: 'ES',
        country: 'CO',
        invoice,
        test: r!.modo === 'test',
        ...(base ? { confirmation: `${base}/pasarelas/epayco/webhook/${encodeURIComponent(c.key)}` } : {}),
        extras: { extra1: c.key, extra2: invoice, extra3: opts.usuario },
      };
      if (opts.email || opts.nombre || opts.telefono) {
        payload.billing = {
          ...(opts.email ? { email: opts.email } : {}),
          ...(opts.nombre ? { name: opts.nombre } : {}),
          ...(opts.telefono ? { mobilePhone: opts.telefono, callingCode: '+57' } : {}),
        };
      }
      const res = await fetch(`${APIFY_BASE}/payment/session/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const data: any = await res.json().catch(() => ({}));
      sessionId = String(data?.data?.sessionId || '');
      if (!res.ok || !sessionId) throw new Error(`session/create (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
    } catch (e: any) {
      this.logger.error(`[pasarelas] crearSesion ${c.key}: ${e?.message}`);
      return { success: false, message: 'ePayco no respondió. Intenta de nuevo en un momento o paga por transferencia.' };
    }

    // Los meses quedan "Procesando": nadie más puede pagarlos mientras tanto.
    const creados = await this.payments.createPayments({
      usuario: opts.usuario,
      montoPerMonth: cuota,
      periodos: v.periodos,
      year: v.periodos[0].anio,
      estado: 'Procesando',
      referencia: `EPAYCO:${invoice}`,
      conjunto: c.nombre || conjunto,
      conjuntoId: c.id,
      pagadoPor: opts.pagadoPor || null,
    });
    if (!creados.success) return { success: false, message: creados.message || 'No se pudo registrar el pago.' };

    const cobro: Cobro = {
      conjuntoKey: c.key, invoice, monto, usuario: opts.usuario, pagoIds: creados.ids,
      estado: 'procesando', creadoEn: new Date().toISOString(),
      periodos: v.periodos, cuota, conjuntoNombre: c.nombre || conjunto, conjuntoId: c.id,
      pagadoPor: opts.pagadoPor || null,
    };
    await this.db().ref(`${COBROS}/${safeKey(invoice)}`).set(cobro);
    return { success: true, sessionId, invoice, monto, meses, test: r!.modo === 'test' };
  }

  // ---------------------------------------------------------------------------
  // Confirmar (desde el frontend o desde el webhook)
  // ---------------------------------------------------------------------------

  async cobro(invoice: string): Promise<Cobro | null> {
    const snap = await this.db().ref(`${COBROS}/${safeKey(invoice)}`).get();
    return snap.exists() ? (snap.val() as Cobro) : null;
  }

  /** Consulta la API pública de validación de ePayco por referencia. */
  private async verificar(ref: string): Promise<TxEpayco | null> {
    try {
      const res = await fetch(`https://secure.epayco.co/validation/v1/reference/${encodeURIComponent(ref)}`);
      if (!res.ok) return null;
      const j: any = await res.json();
      const d = j?.data || j || {};
      return {
        estado: String(d.x_response || d.x_transaction_state || '').trim().toLowerCase(),
        monto: Number(d.x_amount || 0),
        customerId: String(d.x_cust_id_cliente ?? '').trim() || undefined,
        extra1: String(d.x_extra1 ?? '').trim() || undefined,
        extra2: String(d.x_extra2 ?? '').trim() || undefined,
      };
    } catch {
      return null;
    }
  }

  /** Reserva la referencia: una referencia de ePayco confirma un solo cobro. */
  private async reservarRef(ref: string, invoice: string): Promise<boolean> {
    const res = await this.db().ref(`${REFS}/${safeKey(ref)}`).transaction((actual: any) => {
      if (actual && actual.invoice !== invoice) return undefined; // aborta
      return actual || { invoice, at: new Date().toISOString() };
    });
    return !!res.committed;
  }

  async confirmar(invoice: string, ref: string): Promise<{ success: boolean; estado?: string; message?: string }> {
    const cobro = await this.cobro(invoice);
    if (!cobro) return { success: false, message: 'No encontramos ese cobro.' };
    if (cobro.estado === 'confirmado') return { success: true, estado: 'confirmado', message: 'El pago ya estaba registrado.' };
    const referencia = String(ref || '').trim();
    if (!referencia) return { success: false, message: 'Falta la referencia de ePayco.' };

    const r = await this.registro(cobro.conjuntoKey);
    const tx = await this.verificar(referencia);
    if (!tx) return { success: false, estado: 'procesando', message: 'No pudimos verificar el pago con ePayco todavía. Se confirmará solo en unos minutos.' };

    const d = decidirPago(tx, cobro, String(r?.customerId || ''));
    if (d.accion === 'invalido') {
      this.logger.warn(`[pasarelas] ${invoice} ref=${referencia}: ${d.motivo}`);
      return { success: false, message: d.motivo };
    }
    if (d.accion === 'esperar') return { success: true, estado: 'procesando', message: d.motivo };

    if (d.accion === 'rechazar') {
      if (cobro.estado !== 'procesando') return { success: true, estado: cobro.estado, message: 'Los meses ya estaban libres.' };
      // Se borran los meses "Procesando" para que pueda pagarlos de nuevo.
      await Promise.all(cobro.pagoIds.map((id) => this.payments.deletePayment(id)));
      await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'rechazado', ref: referencia, motivo: d.motivo });
      return { success: true, estado: 'rechazado', message: 'El pago no se aprobó. Los meses quedaron libres para pagar de nuevo.' };
    }

    if (!(await this.reservarRef(referencia, invoice))) {
      return { success: false, message: 'Esa referencia de pago ya se usó en otro cobro.' };
    }
    if (cobro.estado === 'cancelado' || cobro.estado === 'rechazado') {
      // El pago llegó después de liberar los meses: se vuelven a crear, ya confirmados.
      const nuevos = await this.payments.createPayments({
        usuario: cobro.usuario, montoPerMonth: cobro.cuota, periodos: cobro.periodos, year: cobro.periodos[0]?.anio,
        estado: 'Confirmado', referencia: `ePayco ref ${referencia} (${invoice})`,
        conjunto: cobro.conjuntoNombre, conjuntoId: cobro.conjuntoId, pagadoPor: cobro.pagadoPor || null,
      });
      if (!nuevos.success) {
        this.logger.error(`[pasarelas] ${invoice} pagado tarde pero no se pudo registrar: ${nuevos.message}`);
        return { success: false, message: `El pago llegó, pero no pudimos registrarlo: ${nuevos.message}. Avísale a la administración.` };
      }
      await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'confirmado', ref: referencia, pagoIds: nuevos.ids, confirmadoEn: new Date().toISOString() });
      return { success: true, estado: 'confirmado', message: 'Pago aprobado. Ya quedaste al día.' };
    }
    await Promise.all(
      cobro.pagoIds.map((id) => this.payments.updatePayment(id, { estado: 'Confirmado', referencia: `ePayco ref ${referencia} (${invoice})` } as any)),
    );
    await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'confirmado', ref: referencia, confirmadoEn: new Date().toISOString() });
    this.logger.log(`[pasarelas] ${cobro.conjuntoKey} cobro ${invoice} confirmado (ref ${referencia}).`);
    return { success: true, estado: 'confirmado', message: 'Pago aprobado. Ya quedaste al día.' };
  }

  /** Aviso de ePayco (respaldo). Exige la firma con las llaves del conjunto. */
  async webhook(conjuntoKey: string, body: Record<string, any>) {
    const key = safeKey(conjuntoKey);
    const r = key ? await this.registro(key) : null;
    if (!r?.secretos) return { success: false, message: 'Conjunto sin pasarela.' };
    let llaves: LlavesEpayco;
    try {
      llaves = this.llavesDe(r);
    } catch {
      return { success: false, message: 'Llaves ilegibles.' };
    }
    if (!firmaEpaycoValida(body, llaves)) {
      this.logger.warn(`[pasarelas] webhook ${key} con firma inválida.`);
      return { success: false, message: 'Firma inválida.' };
    }
    const invoice = String(body.x_extra2 || body.x_id_invoice || '').trim();
    const ref = String(body.x_ref_payco || body.ref_payco || '').trim();
    if (!invoice || !ref) return { success: false, message: 'Faltan datos del cobro.' };
    const cobro = await this.cobro(invoice);
    if (!cobro || cobro.conjuntoKey !== key) return { success: false, message: 'Cobro de otro conjunto.' };
    return this.confirmar(invoice, ref);
  }

  // ---------------------------------------------------------------------------
  // Cobros que no se pagaron: liberar los meses
  // ---------------------------------------------------------------------------

  /** Borra los meses "Procesando" de un cobro sin pagar. Si el pago llega después, confirmar() los recrea. */
  async cancelar(invoice: string, motivo = 'Cerrado sin pagar'): Promise<{ success: boolean; message?: string }> {
    const cobro = await this.cobro(invoice);
    if (!cobro) return { success: false, message: 'No encontramos ese cobro.' };
    if (cobro.estado !== 'procesando') return { success: true };
    await Promise.all((cobro.pagoIds || []).map((id) => this.payments.deletePayment(id)));
    await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'cancelado', motivo, canceladoEn: new Date().toISOString() });
    return { success: true, message: 'Los meses quedaron libres para pagar de nuevo.' };
  }

  /** Cada hora: libera los cobros que llevan más de HORAS_VENCE horas sin respuesta de ePayco. */
  @Cron(process.env.PASARELAS_CRON || '41 * * * *')
  async liberarVencidos() {
    if (!this.firebase.isEnabled()) return;
    try {
      const snap = await this.db().ref(COBROS).orderByChild('estado').equalTo('procesando').get();
      const limite = Date.now() - HORAS_VENCE * 3_600_000;
      const vencidos = Object.values((snap.val() || {}) as Record<string, Cobro>)
        .filter((c) => new Date(c.creadoEn).getTime() < limite);
      for (const c of vencidos) await this.cancelar(c.invoice, 'Sin respuesta de ePayco');
      if (vencidos.length) this.logger.log(`[pasarelas] ${vencidos.length} cobro(s) sin pagar liberados.`);
    } catch (e: any) {
      this.logger.warn(`[pasarelas] liberarVencidos: ${e?.message}`);
    }
  }
}
