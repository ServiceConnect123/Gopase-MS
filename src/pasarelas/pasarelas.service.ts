// ==========================================
// Pasarela de pagos de cada conjunto (ePayco, Wompi, Mercado Pago)
// ==========================================
// El administrador conecta la cuenta del conjunto: pega las llaves (ePayco,
// Wompi) o autoriza a Gopase desde Mercado Pago (OAuth). Los propietarios pagan
// la administración con PSE o tarjeta y la plata llega directo a la cuenta del
// conjunto: Gopase no la recibe ni la toca.
//
// RTDB:
//   pasarelasConjunto/{conjuntoKey}  -> RegistroPasarela (llaves privadas cifradas)
//   pasarelasCobros/{invoice}        -> cobro en curso (usuario, pagos, monto, estado)
//   pasarelasRefs/{proveedor_ref}    -> referencia de pago ya usada (una sola vez)
//   pasarelasOauth/{state}           -> autorización de Mercado Pago en curso
//
// Flujo de pago:
//   1. POST /pasarelas/pago/sesion: valida los meses, crea el cobro en la
//      pasarela del conjunto y deja los meses "Procesando".
//      ePayco: sessionId para el checkout en la página.
//      Wompi y Mercado Pago: URL del checkout (redirige y vuelve a /app/payments).
//   2. El frontend confirma con la referencia (/pasarelas/pago/confirmar).
//   3. Respaldo: la pasarela avisa a /pasarelas/{proveedor}/... /{conjuntoKey}.
//   4. Siempre se verifica la transacción con la pasarela antes de confirmar.
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { AppConfigService } from '../billing/app-config.service';
import { NotificationsService } from '../notifications/notifications.service';
import { frontendUrl } from '../common/app-env';
import { enviosAutomaticosActivos } from '../common/envios-wsp';
import { LineaExtra } from '../payments/cobros-extra.rules';
import { cifradoDisponible, cifrar, descifrar } from './pasarela-crypto';
import {
  CobroPendiente, ModoPasarela, NOMBRE_PROVEEDOR, PROVEEDORES, ProveedorPasarela, RegistroPasarela, TxPasarela,
  decidirPago, estadoParaAdmin, estadoPublico, eventoWompiValido, firmaEpaycoValida, firmaIntegridadWompi,
  modoWompi, mpPorVencer, normalizarLlavesEpayco, normalizarLlavesWompi, safeKey, ultimos4, urlAutorizacionMP,
  validarLlavesEpayco, validarLlavesWompi,
} from './pasarelas.rules';

const APIFY_BASE = 'https://apify.epayco.co';
const MP_API = 'https://api.mercadopago.com';
const wompiApi = (modo: ModoPasarela) => (modo === 'test' ? 'https://sandbox.wompi.co/v1' : 'https://production.wompi.co/v1');
const NODO = 'pasarelasConjunto';
const COBROS = 'pasarelasCobros';
const REFS = 'pasarelasRefs';
const OAUTH = 'pasarelasOauth';

interface Cobro extends CobroPendiente {
  proveedor: ProveedorPasarela;
  usuario: string;
  pagoIds: string[];
  /** cancelado: se cerró sin pagar; los meses se liberaron (si luego llega el pago, se vuelven a crear). */
  estado: 'procesando' | 'confirmado' | 'rechazado' | 'cancelado';
  creadoEn: string;
  ref?: string;
  /** Para volver a crear los meses si el pago llega después de cancelar. */
  periodos: Array<{ mes: string; anio: number }>;
  cuota: number;
  /** Cuotas de cobros obligatorios y aportes voluntarios del mismo cobro (HU-R3.2). */
  extras?: LineaExtra[];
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

type Secretos = Record<string, string>;

@Injectable()
export class PasarelasService {
  private readonly logger = new Logger(PasarelasService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly appConfig: AppConfigService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {}

  private secreto(): string {
    return String(this.config.get<string>('PASARELAS_SECRET_KEY', '') || '');
  }

  private db() {
    return this.firebase.db();
  }

  /** URL pública del backend (la misma que usa ePayco para sus avisos). */
  private async base(): Promise<string> {
    return (await this.appConfig.getEpaycoConfig()).webhookBase;
  }

  private mpApp() {
    return {
      clientId: String(this.config.get<string>('MP_CLIENT_ID', '') || ''),
      clientSecret: String(this.config.get<string>('MP_CLIENT_SECRET', '') || ''),
    };
  }

  private async mpRedirectUri(): Promise<string> {
    const b = await this.base();
    return b ? `${b}/pasarelas/mercadopago/oauth/callback` : '';
  }

  /** Proveedores que se pueden conectar en este servidor. */
  private async disponibles(): Promise<ProveedorPasarela[]> {
    const mp = this.mpApp();
    const conMp = !!(mp.clientId && mp.clientSecret && (await this.mpRedirectUri()));
    return PROVEEDORES.filter((p) => p !== 'mercadopago' || conMp);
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

  private secretosDe(r: RegistroPasarela): Secretos {
    return JSON.parse(descifrar(String(r.secretos || ''), this.secreto()));
  }

  private async anotar(key: string, accion: string, por: string) {
    await this.db().ref(`${NODO}/${key}/historial`).push({ accion, por: por || 'sistema', at: new Date().toISOString() });
  }

  private async guardar(key: string, registro: RegistroPasarela, accion: string, por: string) {
    // update (no set) para conservar el historial; lo que no aplica se borra.
    const limpio: Record<string, any> = { customerId: null, publicKey: null, cuentaId: null, expiraEn: null, ...registro };
    await this.db().ref(`${NODO}/${key}`).update(limpio);
    await this.anotar(key, accion, por);
  }

  // ---------------------------------------------------------------------------
  // Administrador: ver, probar, conectar, desconectar
  // ---------------------------------------------------------------------------

  async estadoAdmin(conjunto: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    const r = await this.registro(c.key);
    const base = await this.base();
    return {
      success: true,
      data: {
        ...estadoParaAdmin(r),
        disponibles: await this.disponibles(),
        cifradoListo: cifradoDisponible(this.secreto()),
        confirmacionAutomatica: !!base,
        /** URL que el admin pega en Wompi → Desarrolladores → URL de eventos. */
        urlEventosWompi: base ? `${base}/pasarelas/wompi/eventos/${encodeURIComponent(c.key)}` : '',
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

  private checkConfirmacion(base: string): CheckPrueba {
    return {
      id: 'confirmacion',
      ok: true,
      titulo: 'Confirmación automática de pagos',
      detalle: base
        ? 'Cuando un pago se apruebe, Gopase lo marca como pagado y el propietario queda al día.'
        : 'Gopase confirma el pago apenas el propietario termina en la pasarela.',
    };
  }

  private fallaRed(id: string, titulo: string, status: number, credencial: string): CheckPrueba {
    return {
      id,
      ok: false,
      titulo,
      detalle: status === 401 || status === 403 || status === 404
        ? `La pasarela no aceptó ${credencial}. Cópiala de nuevo desde su panel.`
        : 'No pudimos comunicarnos con la pasarela. Intenta de nuevo en un momento.',
    };
  }

  private async probarEpayco(raw: any) {
    const ll = normalizarLlavesEpayco(raw);
    const v = validarLlavesEpayco(ll);
    if (!v.ok) return { success: false, checks: [] as CheckPrueba[], errores: v.errores, message: 'Revisa las llaves marcadas.' };
    const checks: CheckPrueba[] = [];
    try {
      await this.loginApify(ll.publicKey, ll.privateKey);
      checks.push({ id: 'llaves', ok: true, titulo: 'Llaves válidas', detalle: 'ePayco reconoció la llave pública y la privada.' });
    } catch (e: any) {
      checks.push(this.fallaRed('llaves', 'Llaves no aceptadas', Number(e?.status || 0), 'la llave pública o la privada'));
      return { success: false, checks, message: checks[0].detalle };
    }
    checks.push({ id: 'firma', ok: true, titulo: 'Llave de firma lista', detalle: 'Con el ID de cliente y la P_KEY validamos que cada aviso de pago venga de ePayco.' });
    checks.push(this.checkConfirmacion(await this.base()));
    return { success: true, checks, llaves: ll };
  }

  private async probarWompi(raw: any) {
    const ll = normalizarLlavesWompi(raw);
    const v = validarLlavesWompi(ll);
    if (!v.ok) return { success: false, checks: [] as CheckPrueba[], errores: v.errores, message: 'Revisa las llaves marcadas.' };
    const api = wompiApi(modoWompi(ll.publicKey));
    const checks: CheckPrueba[] = [];
    const comercio = await fetch(`${api}/merchants/${encodeURIComponent(ll.publicKey)}`).catch(() => null);
    if (!comercio?.ok) {
      checks.push(this.fallaRed('publica', 'Llave pública no aceptada', comercio?.status || 0, 'la llave pública'));
      return { success: false, checks, message: checks[0].detalle };
    }
    const m: any = await comercio.json().catch(() => ({}));
    const nombre = String(m?.data?.name || m?.data?.legal_name || '').trim();
    checks.push({ id: 'publica', ok: true, titulo: 'Cuenta de Wompi encontrada', detalle: nombre ? `Comercio: ${nombre}.` : 'Wompi reconoció la llave pública.' });
    // La llave privada se prueba consultando transacciones (no cobra nada).
    const hoy = new Date().toISOString().slice(0, 10);
    const priv = await fetch(`${api}/transactions?from_date=${hoy}&until_date=${hoy}&page=1&page_size=1`, {
      headers: { Authorization: `Bearer ${ll.privateKey}` },
    }).catch(() => null);
    if (!priv || priv.status === 401 || priv.status === 403) {
      checks.push(this.fallaRed('privada', 'Llave privada no aceptada', priv?.status || 0, 'la llave privada'));
      return { success: false, checks, message: checks[1].detalle };
    }
    checks.push({ id: 'privada', ok: true, titulo: 'Llave privada válida', detalle: 'Con ella Gopase verifica cada pago antes de marcarlo como pagado.' });
    checks.push({ id: 'firma', ok: true, titulo: 'Secretos de integridad y eventos listos', detalle: 'Firman cada cobro y cada aviso de pago de Wompi.' });
    checks.push(this.checkConfirmacion(await this.base()));
    return { success: true, checks, llaves: ll };
  }

  private async probarMercadoPago(accessToken: string) {
    const res = await fetch(`${MP_API}/users/me`, { headers: { Authorization: `Bearer ${accessToken}` } }).catch(() => null);
    if (!res?.ok) {
      const c = this.fallaRed('cuenta', 'Permiso de Mercado Pago no válido', res?.status || 0, 'el permiso');
      c.detalle = res && (res.status === 401 || res.status === 403)
        ? 'El permiso venció o fue retirado. Vuelve a conectar con Mercado Pago.'
        : c.detalle;
      return { success: false, checks: [c], message: c.detalle };
    }
    const u: any = await res.json().catch(() => ({}));
    const quien = String(u?.nickname || u?.email || '').trim();
    return {
      success: true,
      checks: [
        { id: 'cuenta', ok: true, titulo: 'Cuenta de Mercado Pago conectada', detalle: quien ? `Cuenta: ${quien}.` : 'Mercado Pago respondió con el permiso del conjunto.' },
        this.checkConfirmacion(await this.base()),
      ] as CheckPrueba[],
    };
  }

  /**
   * Prueba credenciales sin guardarlas ni cobrar. Si no envía llaves, prueba las
   * guardadas (y anota la fecha de la prueba).
   */
  async probar(conjunto: string, raw: any): Promise<{ success: boolean; checks: CheckPrueba[]; errores?: Record<string, string>; message?: string }> {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, checks: [], message: 'No encontramos el conjunto.' };

    const vacias = !['customerId', 'publicKey', 'privateKey', 'pKey', 'integrity', 'events'].some((k) => String(raw?.[k] ?? '').trim());
    if (vacias) {
      const r = await this.registro(c.key);
      if (!r?.activa || !r.secretos) return { success: false, checks: [], message: 'No hay una pasarela conectada para probar.' };
      let s: Secretos;
      try {
        s = this.secretosDe(r);
      } catch {
        return { success: false, checks: [], message: 'No pudimos leer las llaves guardadas. Vuelve a conectar la pasarela.' };
      }
      let res: { success: boolean; checks: CheckPrueba[]; message?: string };
      if (r.proveedor === 'mercadopago') res = await this.probarMercadoPago(s.accessToken);
      else if (r.proveedor === 'wompi') res = await this.probarWompi({ publicKey: r.publicKey, ...s });
      else res = await this.probarEpayco({ customerId: r.customerId, publicKey: r.publicKey, ...s });
      if (res.success) await this.db().ref(`${NODO}/${c.key}/probadaEn`).set(new Date().toISOString());
      return { success: res.success, checks: res.checks, message: res.message };
    }

    const proveedor = String(raw?.proveedor || 'epayco');
    const res = proveedor === 'wompi' ? await this.probarWompi(raw) : await this.probarEpayco(raw);
    return { success: res.success, checks: res.checks, errores: (res as any).errores, message: (res as any).message };
  }

  /** Conecta ePayco o Wompi con las llaves pegadas. Mercado Pago se conecta con OAuth. */
  async conectar(conjunto: string, raw: any, por: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    if (!cifradoDisponible(this.secreto())) {
      return { success: false, message: 'El servidor aún no tiene configurado el cifrado de llaves. Escríbenos a soporte.' };
    }
    const proveedor = String(raw?.proveedor || 'epayco') as ProveedorPasarela;
    if (proveedor === 'mercadopago') return { success: false, message: 'Mercado Pago se conecta con el botón «Conectar con Mercado Pago».' };
    if (!(await this.disponibles()).includes(proveedor)) return { success: false, message: 'Esa pasarela todavía no está disponible.' };

    const ahora = new Date().toISOString();
    let registro: RegistroPasarela;
    let checks: CheckPrueba[];
    if (proveedor === 'wompi') {
      const p = await this.probarWompi(raw);
      if (!p.success || !p.llaves) return { success: false, errores: p.errores, checks: p.checks, message: p.message };
      const ll = p.llaves;
      checks = p.checks;
      registro = {
        proveedor, modo: modoWompi(ll.publicKey), activa: true, publicKey: ll.publicKey,
        secretos: cifrar(JSON.stringify({ privateKey: ll.privateKey, integrity: ll.integrity, events: ll.events }), this.secreto()),
        ultimos4: { privateKey: ultimos4(ll.privateKey), integrity: ultimos4(ll.integrity), events: ultimos4(ll.events) },
        conectadaPor: por, conectadaEn: ahora, probadaEn: ahora,
      };
    } else {
      const p = await this.probarEpayco(raw);
      if (!p.success || !p.llaves) return { success: false, errores: p.errores, checks: p.checks, message: p.message };
      const ll = p.llaves;
      checks = p.checks;
      registro = {
        proveedor: 'epayco', modo: raw?.modo === 'test' ? 'test' : 'prod', activa: true,
        customerId: ll.customerId, publicKey: ll.publicKey,
        secretos: cifrar(JSON.stringify({ privateKey: ll.privateKey, pKey: ll.pKey }), this.secreto()),
        ultimos4: { privateKey: ultimos4(ll.privateKey), pKey: ultimos4(ll.pKey) },
        conectadaPor: por, conectadaEn: ahora, probadaEn: ahora,
      };
    }
    await this.guardar(c.key, registro, `${NOMBRE_PROVEEDOR[proveedor]} conectada${registro.modo === 'test' ? ' en modo pruebas' : ''}`, por);
    this.logger.log(`[pasarelas] ${c.key} conectó ${proveedor} (${registro.modo}) por ${por}.`);
    return { success: true, checks, data: (await this.estadoAdmin(conjunto)).data };
  }

  async desconectar(conjunto: string, por: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    const r = await this.registro(c.key);
    await this.db().ref(`${NODO}/${c.key}`).update({
      activa: false, secretos: null, ultimos4: null, publicKey: null, customerId: null, cuentaId: null, expiraEn: null,
    });
    await this.anotar(c.key, `${r?.proveedor ? NOMBRE_PROVEEDOR[r.proveedor] : 'Pasarela'} desconectada`, por);
    this.logger.log(`[pasarelas] ${c.key} desconectó la pasarela (por ${por}).`);
    return { success: true, data: (await this.estadoAdmin(conjunto)).data };
  }

  // ---------------------------------------------------------------------------
  // Mercado Pago: autorización (OAuth)
  // ---------------------------------------------------------------------------

  /** URL de Mercado Pago a la que se manda al administrador para autorizar a Gopase. */
  async urlConectarMercadoPago(conjunto: string, por: string) {
    const c = await this.conjuntoDe(conjunto);
    if (!c) return { success: false, message: 'No encontramos el conjunto.' };
    if (!cifradoDisponible(this.secreto())) return { success: false, message: 'El servidor aún no tiene configurado el cifrado de llaves. Escríbenos a soporte.' };
    const app = this.mpApp();
    const redirect = await this.mpRedirectUri();
    if (!app.clientId || !app.clientSecret || !redirect) {
      return { success: false, message: 'Mercado Pago todavía no está habilitado en Gopase.' };
    }
    const state = randomBytes(24).toString('hex');
    await this.db().ref(`${OAUTH}/${state}`).set({ conjuntoKey: c.key, conjunto: c.nombre || conjunto, por, at: Date.now() });
    return { success: true, url: urlAutorizacionMP(app.clientId, redirect, state) };
  }

  /** Vuelta desde Mercado Pago: cambia el código por el permiso y lo guarda cifrado. Devuelve a dónde redirigir. */
  async callbackMercadoPago(code: string, state: string): Promise<string> {
    const volver = (r: string) => `${frontendUrl()}/app/settings?seccion=pagosLinea&mp=${r}`;
    const s = safeKey(state);
    if (!s || !code) return volver('error');
    const snap = await this.db().ref(`${OAUTH}/${s}`).get();
    await this.db().ref(`${OAUTH}/${s}`).remove();
    const pedido: any = snap.val();
    if (!pedido || Date.now() - Number(pedido.at || 0) > 30 * 60_000) return volver('vencido');

    const app = this.mpApp();
    try {
      const res = await fetch(`${MP_API}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code',
          code, redirect_uri: await this.mpRedirectUri(),
        }),
      });
      const t: any = await res.json().catch(() => ({}));
      if (!res.ok || !t?.access_token) throw new Error(`oauth/token (${res.status}): ${JSON.stringify(t).slice(0, 160)}`);
      await this.guardarPermisoMP(pedido.conjuntoKey, t, String(pedido.por || 'admin'), 'Mercado Pago conectada');
      this.logger.log(`[pasarelas] ${pedido.conjuntoKey} conectó Mercado Pago (cuenta ${t.user_id}).`);
      return volver('ok');
    } catch (e: any) {
      this.logger.error(`[pasarelas] callback Mercado Pago: ${e?.message}`);
      return volver('error');
    }
  }

  private async guardarPermisoMP(key: string, t: any, por: string, accion: string) {
    const ahora = new Date().toISOString();
    const expira = new Date(Date.now() + Number(t.expires_in || 15_552_000) * 1000).toISOString();
    await this.guardar(key, {
      proveedor: 'mercadopago',
      modo: t.live_mode === false ? 'test' : 'prod',
      activa: true,
      publicKey: String(t.public_key || ''),
      cuentaId: String(t.user_id || ''),
      expiraEn: expira,
      secretos: cifrar(JSON.stringify({ accessToken: t.access_token, refreshToken: t.refresh_token || '' }), this.secreto()),
      ultimos4: { accessToken: ultimos4(t.access_token) },
      conectadaPor: por, conectadaEn: ahora, probadaEn: ahora,
    }, accion, por);
  }

  /** Cada día: renueva los permisos de Mercado Pago que vencen en menos de 30 días. */
  @Cron(process.env.PASARELAS_MP_CRON || '23 4 * * *')
  async renovarPermisosMP() {
    if (!this.firebase.isEnabled() || !cifradoDisponible(this.secreto())) return;
    const app = this.mpApp();
    if (!app.clientId || !app.clientSecret) return;
    try {
      const todos = ((await this.db().ref(NODO).get()).val() || {}) as Record<string, RegistroPasarela>;
      for (const [key, r] of Object.entries(todos)) {
        if (r?.proveedor !== 'mercadopago' || !r.activa || !r.secretos || !mpPorVencer(r.expiraEn)) continue;
        try {
          const s = this.secretosDe(r);
          const res = await fetch(`${MP_API}/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: s.refreshToken }),
          });
          const t: any = await res.json().catch(() => ({}));
          if (!res.ok || !t?.access_token) throw new Error(`(${res.status}) ${JSON.stringify(t).slice(0, 120)}`);
          await this.guardarPermisoMP(key, t, 'sistema', 'Permiso de Mercado Pago renovado');
        } catch (e: any) {
          this.logger.warn(`[pasarelas] No se pudo renovar Mercado Pago de ${key}: ${e?.message}`);
        }
      }
    } catch (e: any) {
      this.logger.warn(`[pasarelas] renovarPermisosMP: ${e?.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Propietario: crear el cobro
  // ---------------------------------------------------------------------------

  async crearSesion(opts: {
    usuario: string;
    periodos: Array<{ mes: string; anio: number }>;
    /** Cuotas extra y aportes (opcional): se cobran en la misma sesión. */
    extras?: LineaExtra[];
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
    if (!r || !estadoPublico(r).activa) return { success: false, message: 'El conjunto no tiene pagos en línea activos.' };

    const extras = Array.isArray(opts.extras) ? opts.extras : [];
    const pedidos = Array.isArray(opts.periodos) ? opts.periodos : [];
    if (!pedidos.length && !extras.length) return { success: false, message: 'Elige al menos un mes o un cobro.' };
    let periodos: Array<{ mes: string; anio: number }> = [];
    let cuota = 0;
    if (pedidos.length) {
      const v = await this.payments.validarPeriodos(opts.usuario, pedidos);
      if (!v.ok) return { success: false, message: v.message };
      periodos = v.periodos;
      cuota = (await this.payments.getPayableMonths(opts.usuario)).cuota;
      if (!cuota || cuota <= 0) return { success: false, message: 'El conjunto no tiene configurada la cuota de administración.' };
    }

    let s: Secretos;
    try {
      s = this.secretosDe(r);
    } catch {
      return { success: false, message: 'La pasarela del conjunto necesita volver a conectarse. Avísale a la administración.' };
    }

    const invoice = `GP${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

    // Las líneas quedan "Procesando" antes de abrir la pasarela: así se valida
    // todo (meses, cuotas y aportes) y se conoce el monto exacto. Si la pasarela
    // no responde, se borran.
    const creados = await this.payments.crearPagoCompuesto({
      usuario: opts.usuario,
      estado: 'Procesando',
      referencia: `${r.proveedor.toUpperCase()}:${invoice}`,
      conjunto: c.nombre || conjunto,
      conjuntoId: c.id,
      pagadoPor: opts.pagadoPor || null,
      esPersonal: true,
      admin: periodos.length ? { periodos, montoPerMonth: cuota } : null,
      extras,
    });
    if (!creados.success) return { success: false, message: creados.message || 'No se pudo registrar el pago.' };
    const lineas = creados.pagos.map((p: any) => ({ titulo: String(p.concepto || ''), valor: Math.round(Number(p.valor) || 0) }));
    const monto = lineas.reduce((t, l) => t + l.valor, 0);
    const liberar = () => Promise.all(creados.ids.map((id) => this.payments.deletePayment(id))).catch(() => undefined);
    if (monto <= 0) { await liberar(); return { success: false, message: 'El total a pagar es cero.' }; }
    const meses = lineas.map((l) => l.titulo);
    const descripcion = `${meses.join(', ')} · ${opts.usuario}`.slice(0, 250);
    const base = await this.base();
    const volverA = `${frontendUrl()}/app/payments?pasarela=${r.proveedor}&invoice=${invoice}`;

    let sessionId = '';
    let checkoutUrl = '';
    try {
      if (r.proveedor === 'epayco') {
        const token = await this.loginApify(String(r.publicKey), s.privateKey);
        const payload: Record<string, any> = {
          checkout_version: '2',
          name: `${periodos.length ? 'Administración' : 'Pago'} ${c.nombre || conjunto}`,
          currency: 'COP', amount: monto, description: descripcion, lang: 'ES', country: 'CO', invoice,
          test: r.modo === 'test',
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
      } else if (r.proveedor === 'wompi') {
        const centavos = monto * 100;
        const q = new URLSearchParams({
          'public-key': String(r.publicKey),
          currency: 'COP',
          'amount-in-cents': String(centavos),
          reference: invoice,
          'signature:integrity': firmaIntegridadWompi(invoice, centavos, 'COP', s.integrity),
          'redirect-url': volverA,
        });
        if (opts.email) q.set('customer-data:email', opts.email);
        if (opts.nombre) q.set('customer-data:full-name', opts.nombre);
        checkoutUrl = `https://checkout.wompi.co/p/?${q.toString()}`;
      } else {
        const res = await fetch(`${MP_API}/checkout/preferences`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.accessToken}` },
          body: JSON.stringify({
            items: lineas.map((l) => ({ title: l.titulo.slice(0, 250), quantity: 1, currency_id: 'COP', unit_price: l.valor })),
            payer: { ...(opts.email ? { email: opts.email } : {}), ...(opts.nombre ? { name: opts.nombre } : {}) },
            external_reference: invoice,
            back_urls: { success: volverA, failure: volverA, pending: volverA },
            auto_return: 'approved',
            ...(base ? { notification_url: `${base}/pasarelas/mercadopago/webhook/${encodeURIComponent(c.key)}` } : {}),
            statement_descriptor: periodos.length ? 'ADMINISTRACION' : 'CONJUNTO',
          }),
        });
        const data: any = await res.json().catch(() => ({}));
        checkoutUrl = String(data?.init_point || '');
        if (!res.ok || !checkoutUrl) throw new Error(`preferences (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
      }
    } catch (e: any) {
      this.logger.error(`[pasarelas] crearSesion ${c.key} (${r.proveedor}): ${e?.message}`);
      await liberar();
      return { success: false, message: `${NOMBRE_PROVEEDOR[r.proveedor]} no respondió. Intenta de nuevo en un momento o paga por transferencia.` };
    }

    const cobro: Cobro = {
      proveedor: r.proveedor, conjuntoKey: c.key, invoice, monto, usuario: opts.usuario, pagoIds: creados.ids,
      estado: 'procesando', creadoEn: new Date().toISOString(),
      periodos, cuota, ...(extras.length ? { extras } : {}), conjuntoNombre: c.nombre || conjunto, conjuntoId: c.id,
      pagadoPor: opts.pagadoPor || null,
    };
    await this.db().ref(`${COBROS}/${safeKey(invoice)}`).set(cobro);
    return { success: true, proveedor: r.proveedor, sessionId, checkoutUrl, invoice, monto, meses, test: r.modo === 'test' };
  }

  // ---------------------------------------------------------------------------
  // Confirmar (desde el frontend o desde los avisos de la pasarela)
  // ---------------------------------------------------------------------------

  async cobro(invoice: string): Promise<Cobro | null> {
    const k = safeKey(invoice);
    if (!k) return null;
    const snap = await this.db().ref(`${COBROS}/${k}`).get();
    return snap.exists() ? (snap.val() as Cobro) : null;
  }

  /** Consulta la transacción en la pasarela del conjunto (siempre del lado del servidor). */
  private async verificar(proveedor: ProveedorPasarela, r: RegistroPasarela | null, ref: string, cobro?: Cobro): Promise<TxPasarela | null> {
    try {
      if (proveedor === 'wompi') {
        if (!r?.secretos || !cobro) return null;
        const s = this.secretosDe(r);
        // Búsqueda por referencia con la llave privada del conjunto: solo devuelve
        // transacciones de SU comercio (una transacción de otra cuenta no aparece).
        const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);
        const desde = dia(new Date(cobro.creadoEn).getTime() - 86_400_000);
        const hasta = dia(Date.now() + 86_400_000);
        const q = new URLSearchParams({ reference: cobro.invoice, from_date: desde, until_date: hasta, page: '1', page_size: '50' });
        const res = await fetch(`${wompiApi(r.modo)}/transactions?${q.toString()}`, { headers: { Authorization: `Bearer ${s.privateKey}` } });
        if (!res.ok) return null;
        const lista: any[] = (await res.json())?.data || [];
        const d = lista.find((t) => String(t?.id) === ref);
        if (!d) return null;
        return { estado: String(d.status || '').toLowerCase(), monto: Number(d.amount_in_cents || 0) / 100, extra2: String(d.reference || '') || undefined };
      }
      if (proveedor === 'mercadopago') {
        if (!r?.secretos) return null;
        const s = this.secretosDe(r);
        const res = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(ref)}`, { headers: { Authorization: `Bearer ${s.accessToken}` } });
        if (!res.ok) return null;
        const d: any = await res.json();
        return {
          estado: String(d.status || '').toLowerCase(),
          monto: Number(d.transaction_amount || 0),
          customerId: d.collector_id != null ? String(d.collector_id) : undefined,
          extra2: String(d.external_reference || '') || undefined,
        };
      }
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

  /** Reserva la referencia: una referencia de pago confirma un solo cobro. */
  private async reservarRef(proveedor: string, ref: string, invoice: string): Promise<boolean> {
    const res = await this.db().ref(`${REFS}/${safeKey(`${proveedor}_${ref}`)}`).transaction((actual: any) => {
      if (actual && actual.invoice !== invoice) return undefined; // aborta
      return actual || { invoice, at: new Date().toISOString() };
    });
    return !!res.committed;
  }

  /**
   * @param avisoFirmado true cuando viene de un aviso de la pasarela con firma
   *   válida del conjunto (prueba que el pago llegó a su cuenta).
   * @param txAviso la transacción tal como vino en un aviso firmado (Wompi):
   *   se usa en vez de consultarla de nuevo.
   */
  async confirmar(invoice: string, ref: string, avisoFirmado = false, txAviso?: TxPasarela): Promise<{ success: boolean; estado?: string; message?: string }> {
    const cobro = await this.cobro(invoice);
    if (!cobro) return { success: false, message: 'No encontramos ese cobro.' };
    if (cobro.estado === 'confirmado') return { success: true, estado: 'confirmado', message: 'El pago ya estaba registrado.' };
    const referencia = String(ref || '').trim();
    if (!referencia) return { success: false, message: 'Falta la referencia del pago.' };
    const proveedor: ProveedorPasarela = cobro.proveedor || 'epayco';

    const r = await this.registro(cobro.conjuntoKey);
    const tx = avisoFirmado && txAviso ? txAviso : await this.verificar(proveedor, r, referencia, cobro);
    if (!tx) return { success: false, estado: 'procesando', message: 'No pudimos verificar el pago todavía. Se confirmará solo en unos minutos.' };

    const cuenta = proveedor === 'mercadopago' ? String(r?.cuentaId || '') : proveedor === 'epayco' ? String(r?.customerId || '') : '';
    const d = decidirPago(tx, cobro, cuenta);
    if (d.accion === 'invalido') {
      this.logger.warn(`[pasarelas] ${invoice} ref=${referencia}: ${d.motivo}`);
      return { success: false, message: d.motivo };
    }
    if (d.accion === 'esperar') return { success: true, estado: 'procesando', message: 'Tu pago sigue en proceso. Te avisaremos cuando se apruebe.' };
    // ePayco: la consulta pública no siempre dice a qué cuenta llegó el pago. Sin
    // ese dato, solo el aviso firmado con las llaves del conjunto lo confirma.
    if (d.accion === 'confirmar' && proveedor === 'epayco' && !tx.customerId && !avisoFirmado) {
      return { success: true, estado: 'procesando', message: 'Estamos confirmando tu pago con ePayco. Quedará al día en unos minutos.' };
    }

    if (d.accion === 'rechazar') {
      if (cobro.estado !== 'procesando') return { success: true, estado: cobro.estado, message: 'Los meses ya estaban libres.' };
      // Se borran los meses "Procesando" para que pueda pagarlos de nuevo.
      await Promise.all(cobro.pagoIds.map((id) => this.payments.deletePayment(id)));
      await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'rechazado', ref: referencia, motivo: d.motivo });
      return { success: true, estado: 'rechazado', message: 'El pago no se aprobó. Los meses quedaron libres para pagar de nuevo.' };
    }

    if (!(await this.reservarRef(proveedor, referencia, invoice))) {
      return { success: false, message: 'Esa referencia de pago ya se usó en otro cobro.' };
    }
    // Es la referencia que sale en el recibo: pasarela + referencia de la transacción.
    const nota = `${NOMBRE_PROVEEDOR[proveedor]} · ref ${referencia}`;
    if (cobro.estado === 'cancelado' || cobro.estado === 'rechazado') {
      // El pago llegó después de liberar los meses: se vuelven a crear, ya confirmados.
      const nuevos = await this.payments.crearPagoCompuesto({
        usuario: cobro.usuario, estado: 'Confirmado', referencia: nota,
        conjunto: cobro.conjuntoNombre, conjuntoId: cobro.conjuntoId, pagadoPor: cobro.pagadoPor || null,
        esPersonal: true,
        admin: cobro.periodos?.length ? { periodos: cobro.periodos, montoPerMonth: cobro.cuota } : null,
        extras: cobro.extras || [],
      });
      if (!nuevos.success) {
        this.logger.error(`[pasarelas] ${invoice} pagado tarde pero no se pudo registrar: ${nuevos.message}`);
        return { success: false, message: `El pago llegó, pero no pudimos registrarlo: ${nuevos.message}. Avísale a la administración.` };
      }
      await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'confirmado', ref: referencia, pagoIds: nuevos.ids, confirmadoEn: new Date().toISOString() });
      this.enviarRecibo(invoice, nuevos.ids, cobro);
      return { success: true, estado: 'confirmado', message: 'Pago aprobado. Ya quedaste al día.' };
    }
    await Promise.all(cobro.pagoIds.map((id) => this.payments.updatePayment(id, { estado: 'Confirmado', referencia: nota } as any)));
    await this.db().ref(`${COBROS}/${safeKey(invoice)}`).update({ estado: 'confirmado', ref: referencia, confirmadoEn: new Date().toISOString() });
    this.logger.log(`[pasarelas] ${cobro.conjuntoKey} cobro ${invoice} confirmado (${proveedor} ${referencia}).`);
    this.enviarRecibo(invoice, cobro.pagoIds, cobro);
    return { success: true, estado: 'confirmado', message: 'Pago aprobado. Ya quedaste al día.' };
  }

  /**
   * Envía el recibo del pago (con la referencia de la pasarela) por el WhatsApp
   * del conjunto, si el propietario tiene teléfono registrado. Una sola vez por
   * cobro. No bloquea la confirmación: si falla, queda anotado en el cobro y el
   * administrador puede reenviarlo desde Pagos.
   */
  private enviarRecibo(invoice: string, pagoIds: string[], cobro: Cobro): void {
    const ref = this.db().ref(`${COBROS}/${safeKey(invoice)}/recibo`);
    void (async () => {
      // Reserva: si dos confirmaciones llegan juntas (navegador y aviso), solo una envía.
      // Sin envíos automáticos por WhatsApp: el recibo queda en la app (Mis pagos)
      // y la administración puede enviarlo a mano desde Pagos.
      if (!enviosAutomaticosActivos()) {
        await ref.transaction((actual: any) => (actual ? undefined : { estado: 'manual', at: new Date().toISOString() }));
        return;
      }
      const t = await ref.transaction((actual: any) => (actual ? undefined : { estado: 'enviando', at: new Date().toISOString() }));
      if (!t.committed) return;
      try {
        const r = await this.payments.buildReceiptData(pagoIds);
        if (!r.ok) throw new Error(r.message);
        const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
        const u = usuarios[safeKey(r.usuario)] || {};
        const telefono = String(u.phone ?? u.telefono ?? '').trim();
        if (telefono.replace(/\D/g, '').length < 10) {
          await ref.set({ estado: 'sin_telefono', at: new Date().toISOString() });
          return;
        }
        const nombre = String(u.nombre || r.usuario).split(' ')[0];
        const meses = cobro.periodos?.length || 0;
        const total = new Intl.NumberFormat('es-CO').format(cobro.monto);
        const que = cobro.extras?.length ? 'tu pago en línea' : `tu pago en línea de *${meses > 1 ? `${meses} meses` : `Administración ${cobro.periodos[0]?.mes} ${cobro.periodos[0]?.anio}`}*`;
        const caption = `Hola ${nombre}, recibimos ${que} por *$ ${total}*. ` +
          `Ya quedaste al día. Referencia: ${r.data.referencia || invoice}. Conjunto ${r.conjunto}.`;
        const envio = await this.notifications.sendReceipt({ telefono, caption, receipt: r.data, conjunto: r.conjunto });
        await ref.set({ estado: envio.ok ? 'enviado' : 'fallo', detalle: envio.message, at: new Date().toISOString() });
        if (!envio.ok) this.logger.warn(`[pasarelas] recibo ${invoice} no enviado: ${envio.message}`);
      } catch (e: any) {
        await ref.set({ estado: 'fallo', detalle: String(e?.message || e).slice(0, 200), at: new Date().toISOString() }).catch(() => undefined);
        this.logger.warn(`[pasarelas] recibo ${invoice}: ${e?.message}`);
      }
    })().catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Avisos de las pasarelas (respaldo, públicos)
  // ---------------------------------------------------------------------------

  private async registroDeAviso(conjuntoKey: string, proveedor: ProveedorPasarela) {
    const key = safeKey(conjuntoKey);
    const r = key ? await this.registro(key) : null;
    if (!r?.secretos || r.proveedor !== proveedor) return null;
    try {
      return { key, r, s: this.secretosDe(r) };
    } catch {
      return null;
    }
  }

  /** Aviso de ePayco. Exige la firma con las llaves del conjunto. */
  async webhook(conjuntoKey: string, body: Record<string, any>) {
    const x = await this.registroDeAviso(conjuntoKey, 'epayco');
    if (!x) return { success: false, message: 'Conjunto sin ePayco.' };
    if (!firmaEpaycoValida(body, { customerId: String(x.r.customerId || ''), pKey: x.s.pKey })) {
      this.logger.warn(`[pasarelas] aviso ePayco ${x.key} con firma inválida.`);
      return { success: false, message: 'Firma inválida.' };
    }
    const invoice = String(body.x_extra2 || body.x_id_invoice || '').trim();
    const ref = String(body.x_ref_payco || body.ref_payco || '').trim();
    if (!invoice || !ref) return { success: false, message: 'Faltan datos del cobro.' };
    const cobro = await this.cobro(invoice);
    if (!cobro || cobro.conjuntoKey !== x.key) return { success: false, message: 'Cobro de otro conjunto.' };
    return this.confirmar(invoice, ref, true);
  }

  /** Evento de Wompi. Exige el checksum con el secreto de eventos del conjunto. */
  async eventoWompi(conjuntoKey: string, body: any, headerChecksum?: string) {
    const x = await this.registroDeAviso(conjuntoKey, 'wompi');
    if (!x) return { success: false, message: 'Conjunto sin Wompi.' };
    if (!eventoWompiValido(body, x.s.events, headerChecksum)) {
      this.logger.warn(`[pasarelas] evento Wompi ${x.key} con firma inválida.`);
      return { success: false, message: 'Firma inválida.' };
    }
    if (body?.event !== 'transaction.updated') return { success: true, message: 'Evento ignorado.' };
    const tx = body?.data?.transaction || {};
    const invoice = String(tx.reference || '').trim();
    const cobro = invoice ? await this.cobro(invoice) : null;
    if (!cobro || cobro.conjuntoKey !== x.key) return { success: true, message: 'Cobro desconocido.' };
    return this.confirmar(invoice, String(tx.id || ''), true, {
      estado: String(tx.status || '').toLowerCase(),
      monto: Number(tx.amount_in_cents || 0) / 100,
      extra2: invoice,
    });
  }

  /** Aviso de Mercado Pago. No trae firma propia del conjunto: el pago se consulta con su permiso. */
  async avisoMercadoPago(conjuntoKey: string, tipo: string, id: string) {
    if (!/payment/i.test(tipo) || !id) return { success: true, message: 'Aviso ignorado.' };
    const x = await this.registroDeAviso(conjuntoKey, 'mercadopago');
    if (!x) return { success: false, message: 'Conjunto sin Mercado Pago.' };
    const tx = await this.verificar('mercadopago', x.r, id);
    const invoice = String(tx?.extra2 || '').trim();
    const cobro = invoice ? await this.cobro(invoice) : null;
    if (!cobro || cobro.conjuntoKey !== x.key) return { success: true, message: 'Cobro desconocido.' };
    return this.confirmar(invoice, id);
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

  /** Cada hora: libera los cobros que llevan más de HORAS_VENCE horas sin respuesta de la pasarela. */
  @Cron(process.env.PASARELAS_CRON || '41 * * * *')
  async liberarVencidos() {
    if (!this.firebase.isEnabled()) return;
    try {
      const snap = await this.db().ref(COBROS).orderByChild('estado').equalTo('procesando').get();
      const limite = Date.now() - HORAS_VENCE * 3_600_000;
      const vencidos = Object.values((snap.val() || {}) as Record<string, Cobro>)
        .filter((c) => new Date(c.creadoEn).getTime() < limite);
      for (const c of vencidos) await this.cancelar(c.invoice, 'Sin respuesta de la pasarela');
      if (vencidos.length) this.logger.log(`[pasarelas] ${vencidos.length} cobro(s) sin pagar liberados.`);
    } catch (e: any) {
      this.logger.warn(`[pasarelas] liberarVencidos: ${e?.message}`);
    }
  }
}
