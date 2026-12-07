import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { PropertiesService } from '../properties/properties.service';
import { MensajeAgente, WhatsappService } from '../whatsapp/whatsapp.service';
import { AccesosService } from '../accesos/accesos.service';
import { pideAccesos } from '../users/accesos.rules';
import { generarConIA, hoyColombia, parsearJsonIA } from '../ai/gemini';
import { frontendUrl } from '../common/app-env';
import { listaMetodos, metodosPublicos, tarifaDeUsuario } from '../cuota/cuota.rules';
import {
  ContextoAgente,
  ESTADO_SALUD_INICIAL,
  EstadoAlertasSalud,
  LimitadorMensajes,
  MAX_HISTORIAL,
  PAUSA_HUMANO_MS,
  RESPUESTA_COMPROBANTE,
  RESPUESTA_ESCALADO,
  RESPUESTA_LIMITE,
  RESPUESTA_SIN_IA,
  Turno,
  leerRespuestaAgente,
  pideHumano,
  promptAgente,
  revisarSaludGlobal,
  contactoAdministracion,
  proximoMesPorPagar,
  textoZona,
  textoContexto,
  textoEscalamiento,
  ult10,
  ultimosPagos,
  usuarioPorTelefono,
} from './agente.rules';
import { umbralesSalud } from '../consola/consola.rules';

const RAIZ = 'agente';
/** Espera para juntar varios mensajes seguidos del mismo chat en una sola respuesta. */
const AGRUPAR_MS = 4000;
/** Cada cuánto se revisa la salud del número global. */
const REVISION_SALUD_MS = 15 * 60 * 1000;
const numEnv = (v: unknown, def: number) => {
  const n = Number(v);
  return v !== undefined && String(v).trim() !== '' && Number.isFinite(n) && n >= 0 ? n : def;
};

/**
 * Agente de atención al cliente en el WhatsApp GLOBAL de GoPase (ver
 * agente.rules.ts). Se desactiva con AGENTE_GOPASE=off. La IA usa
 * GOPASE_GEMINI_KEY si existe; si no, la clave de Gemini del conjunto del usuario.
 */
/** Alertas de salud ya enviadas (para no repetirlas tras un deploy). */
const ESTADO_SALUD_RTDB = 'consola/wsp_global/estadoAlertas';

@Injectable()
export class AgenteService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgenteService.name);
  private readonly limitador = new LimitadorMensajes(20, 60 * 60 * 1000);
  private readonly pendientes = new Map<string, { textos: string[]; imagen: boolean; m: MensajeAgente; timer: ReturnType<typeof setTimeout> }>();
  private saludTimer: NodeJS.Timeout | null = null;
  private estadoSalud: EstadoAlertasSalud = { ...ESTADO_SALUD_INICIAL };

  constructor(
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly properties: PropertiesService,
    private readonly whatsapp: WhatsappService,
    private readonly accesos: AccesosService,
  ) {}

  onModuleInit() {
    if (String(process.env.AGENTE_GOPASE || '').toLowerCase() === 'off') {
      this.logger.log('Agente de GoPase desactivado (AGENTE_GOPASE=off): solo se atiende «quiero mis accesos».');
      // Aun sin agente, el número global entrega los accesos a quien los pide.
      this.whatsapp.alRecibirAgente(async (m) => {
        if (!pideAccesos(m.texto) || m.tieneImagen || !this.firebase.isEnabled()) return;
        if (this.limitador.registrar(this.chatKey(m.chatJid)) === 'silencio') return;
        const usuarios = await this.firebase.liveValues<any>('mirror/usuarios');
        await this.accesos.atenderPedido(m, usuarios);
      });
      return;
    }
    this.whatsapp.alRecibirAgente((m) => this.recibir(m));
    this.saludTimer = setInterval(() => {
      this.revisarSalud().catch((e) => this.logger.warn(`[agente] Revisión de salud falló: ${e?.message}`));
    }, REVISION_SALUD_MS);
    this.saludTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.saludTimer) clearInterval(this.saludTimer);
  }

  /**
   * Avisa al superadmin por WhatsApp si el número global dejó de recibir chats
   * privados o se reconecta demasiado. Se configura con AGENTE_ALERTA_SIN_MENSAJES_H
   * (horas, 0 = no avisar; por defecto 24) y AGENTE_ALERTA_CAIDAS_HORA (por defecto 6).
   * Si el superadmin los guardó en la consola (RTDB config/consola), mandan esos.
   */
  async revisarSalud(ahora = Date.now()): Promise<void> {
    const salud = this.whatsapp.saludGlobal();
    const consola = this.firebase.isEnabled()
      ? await this.firebase.db().ref('config/consola').get().then((s) => s.val()).catch(() => null)
      : null;
    const umbral = umbralesSalud(
      consola,
      numEnv(process.env.AGENTE_ALERTA_SIN_MENSAJES_H, 3),
      numEnv(process.env.AGENTE_ALERTA_CAIDAS_HORA, 6),
    );
    // Lo ya avisado sobrevive a los deploys: sin esto se repetía el aviso
    // tras cada reinicio.
    if (!this.estadoSaludCargado && this.firebase.isEnabled()) {
      const g = await this.firebase.db().ref(ESTADO_SALUD_RTDB).get().then((x) => x.val()).catch(() => null);
      if (g && typeof g === 'object') this.estadoSalud = { ...this.estadoSalud, ...g };
      this.estadoSaludCargado = true;
    }
    const r = revisarSaludGlobal(salud, this.estadoSalud, ahora, {
      sinMensajesMs: umbral.sinMensajesH * 3_600_000,
      maxCaidasHora: umbral.caidasHora,
      silencioCaidasMs: 3 * 3_600_000,
      soloDeDia: true,
      maxFallosDescifradoHora: 3,
    });
    if (JSON.stringify(r.estado) !== JSON.stringify(this.estadoSalud) && this.firebase.isEnabled()) {
      this.firebase.db().ref(ESTADO_SALUD_RTDB).set(r.estado).catch(() => undefined);
    }
    this.estadoSalud = r.estado;
    if (!r.avisos.length) return;
    if (consola && consola.alertasWhatsapp === false) {
      for (const aviso of r.avisos) this.logger.warn(`[agente] Alerta de salud (no se envía: alertas apagadas en la consola): ${aviso.split('\n')[1] || aviso}`);
      return;
    }
    const destinos = await this.telefonosSuperAdmin().catch(() => [] as string[]);
    for (const aviso of r.avisos) {
      this.logger.warn(`[agente] Alerta de salud del número global: ${aviso.split('\n')[1] || aviso}`);
      for (const tel of destinos) await this.whatsapp.sendMessage(tel, aviso, null, 'gopase').catch(() => false);
    }
    if (!destinos.length) this.logger.warn('[agente] No hay teléfono de superadmin para la alerta de salud.');
  }

  private estadoSaludCargado = false;

  private encendidoCache: { v: boolean; at: number } | null = null;
  /** ¿El superadmin dejó el agente encendido en la consola? (config/consola.agenteActivo, 30 s de caché). */
  private async agenteEncendido(): Promise<boolean> {
    const ahora = Date.now();
    if (this.encendidoCache && ahora - this.encendidoCache.at < 30_000) return this.encendidoCache.v;
    const v = await this.firebase.db().ref('config/consola/agenteActivo').get().then((x) => x.val()).catch(() => null);
    const encendido = v !== false;
    this.encendidoCache = { v: encendido, at: ahora };
    return encendido;
  }

  private chatKey(jid: string) {
    return String(jid || '').replace(/[.#$/\[\]]/g, '_');
  }

  /** Junta los mensajes seguidos del mismo chat y los atiende juntos. */
  private async recibir(m: MensajeAgente): Promise<void> {
    const k = m.chatJid;
    const p = this.pendientes.get(k);
    if (p) clearTimeout(p.timer);
    const acum = p || { textos: [] as string[], imagen: false, m, timer: null as any };
    if (m.texto) acum.textos.push(m.texto);
    acum.imagen = acum.imagen || m.tieneImagen;
    acum.m = { ...m, telefono: m.telefono || acum.m.telefono };
    acum.timer = setTimeout(() => {
      this.pendientes.delete(k);
      this.atender({ ...acum.m, texto: acum.textos.join('\n'), tieneImagen: acum.imagen }).catch((e) =>
        this.logger.warn(`[agente] Error atendiendo: ${e?.message}`),
      );
    }, AGRUPAR_MS);
    this.pendientes.set(k, acum);
  }

  async atender(m: MensajeAgente): Promise<void> {
    if (!this.firebase.isEnabled()) return;
    const usuarios = await this.firebase.liveValues<any>('mirror/usuarios');
    // «Quiero mis accesos»: se responde con el usuario y un enlace de
    // activación, también a números no registrados (para decirles qué hacer).
    if (pideAccesos(m.texto) && !m.tieneImagen) {
      const lim = this.limitador.registrar(this.chatKey(m.chatJid));
      if (lim === 'silencio') return;
      await this.accesos.atenderPedido(m, usuarios);
      return;
    }
    // Agente apagado desde la consola: solo se atiende «quiero mis accesos» (arriba).
    if (!(await this.agenteEncendido())) {
      this.logger.log('[agente] Apagado desde la consola: no se responde.');
      return;
    }
    const usuario = usuarioPorTelefono(usuarios, m.telefono);
    // Números desconocidos no se atienden. El superadmin es quien responde: tampoco.
    // Solo los últimos 4 dígitos en los logs (sin datos personales completos).
    const quien = `${m.telefono ? '…' + String(m.telefono).slice(-4) : 'sin teléfono'} (${m.chatJid.endsWith('@lid') ? 'lid' : 'pn'})`;
    if (!usuario) {
      this.logger.log(`[agente] Ignorado ${quien}: número no registrado.`);
      return;
    }
    // Solo superadmin (sin perfil de admin/residente con ese número): es quien atiende.
    if (usuario._rol === 'superadmin') {
      this.logger.log(`[agente] Ignorado ${quien}: es superadmin (es quien atiende).`);
      return;
    }
    this.logger.log(`[agente] Mensaje de ${quien}, rol ${usuario._rol}.`);

    const ck = this.chatKey(m.chatJid);
    const db = this.firebase.db();
    const texto = String(m.texto || '').trim();
    // El número del superadmin (quien recibe los casos) nunca queda en pausa:
    // así puede probar el agente aunque su chat se haya pausado antes.
    const esSuper = (await this.telefonosSuperAdmin(usuarios)).includes(ult10(m.telefono));
    const pausa = esSuper ? 0 : Number((await db.ref(`${RAIZ}/pausas/${ck}`).get()).val() || 0);
    if (pausa > Date.now()) {
      this.logger.log(`[agente] Chat en pausa (atiende una persona): no se responde.`);
      if (texto) await this.guardarTurnos(ck, [{ r: 'u', t: texto, ts: Date.now() }]);
      return;
    }

    const lim = this.limitador.registrar(ck);
    if (lim === 'silencio') {
      this.logger.log(`[agente] Límite de mensajes por hora alcanzado: no se responde.`);
      return;
    }
    // Desde aquí siempre hay respuesta: leído y "escribiendo…" mientras piensa.
    this.whatsapp.empezarAEscribir(m.chatJid, m.telefono);
    try {
      await this.atenderConRespuesta(m, usuario, ck, texto, lim);
    } finally {
      this.whatsapp.dejarDeEscribir(m.chatJid, m.telefono);
    }
  }

  /** Arma y envía la respuesta del agente (ya validado quién escribe). */
  private async atenderConRespuesta(m: MensajeAgente, usuario: any, ck: string, texto: string, lim: string): Promise<void> {
    if (lim === 'aviso') {
      await this.responder(m, RESPUESTA_LIMITE);
      return;
    }

    const conjunto = String(usuario.conjunto || '');
    const nombre = String(usuario.nombre || m.nombre || '').trim();

    // Comprobantes: no se registran por este número.
    if (m.tieneImagen && !texto) {
      await this.responder(m, RESPUESTA_COMPROBANTE(conjunto));
      return;
    }

    if (pideHumano(texto)) {
      await this.escalar(m, usuario, texto, 'Pidió hablar con un asesor');
      return;
    }

    const contexto = await this.contexto(usuario).catch((e) => {
      this.logger.warn(`[agente] Contexto incompleto: ${e?.message}`);
      return { nombre, rol: usuario._rol, conjunto } as ContextoAgente;
    });
    const historial = await this.historial(ck);
    const apiKey = String(process.env.GOPASE_GEMINI_KEY || '').trim() || (await this.claveConjunto(conjunto));
    if (!apiKey) {
      await this.escalar(m, usuario, texto, 'Sin IA configurada', RESPUESTA_SIN_IA);
      return;
    }

    const prompt = promptAgente({
      appUrl: frontendUrl(process.env.FRONTEND_URL),
      contexto: textoContexto(contexto) + (m.tieneImagen ? '\n(El usuario adjuntó una imagen, posiblemente un comprobante.)' : ''),
      historial,
      mensaje: texto,
      hoy: hoyColombia(),
    });
    const r = await generarConIA({ apiKey, parts: [{ text: prompt }], json: true, temperature: 0.3, timeoutMs: 15000, deadlineMs: 25000 });
    const out = r.ok ? leerRespuestaAgente(parsearJsonIA(r.text || '')) : null;
    if (!out) {
      await this.escalar(m, usuario, texto, `IA no disponible (${r.motivo || 'respuesta'})`, RESPUESTA_SIN_IA);
      return;
    }
    if (!(await this.responder(m, out.respuesta))) {
      await this.escalar(m, usuario, texto, 'La respuesta del agente no se pudo enviar', null);
      return;
    }
    await this.guardarTurnos(ck, [
      { r: 'u', t: texto, ts: Date.now() },
      { r: 'a', t: out.respuesta, ts: Date.now() },
    ]);
    // La respuesta de la IA ya avisa que pasa el caso: no se manda otro mensaje.
    if (out.escalar) await this.escalar(m, usuario, texto, out.motivo || 'El agente no pudo resolverlo', null);
  }

  /** Responde al chat y deja en el log si salió o no (antes fallaba en silencio). */
  private async responder(m: MensajeAgente, texto: string): Promise<boolean> {
    const ok = await this.whatsapp.responderGlobal(m.chatJid, texto, m.telefono, { humano: true }).catch(() => false);
    if (!ok) this.logger.warn(`[agente] No se pudo enviar la respuesta a …${String(m.telefono || '').slice(-4) || 'sin teléfono'}.`);
    return ok;
  }

  /** Pasa el caso al superadministrador y pausa el agente en ese chat. */
  private async escalar(m: MensajeAgente, usuario: any, texto: string, motivo: string, respuesta: string | null = RESPUESTA_ESCALADO) {
    const ck = this.chatKey(m.chatJid);
    this.logger.log(`[agente] Caso pasado al superadmin: ${motivo}.`);
    if (respuesta) {
      await this.responder(m, respuesta);
      await this.guardarTurnos(ck, [
        { r: 'u', t: texto || '(imagen)', ts: Date.now() },
        { r: 'a', t: respuesta, ts: Date.now() },
      ]);
    }
    // Si quien escribe también es superadmin (mismo número), no se pausa: el
    // aviso le llega a él mismo y así puede seguir probando el agente.
    const destinos = await this.telefonosSuperAdmin();
    const esSuper = destinos.includes(ult10(m.telefono));
    if (!esSuper) await this.pausar(m.chatJid);
    const aviso = textoEscalamiento({
      nombre: String(usuario?.nombre || m.nombre || ''),
      rol: String(usuario?._rol || ''),
      conjunto: String(usuario?.conjunto || ''),
      unidad: String(usuario?.parcela || ''),
      telefono: m.telefono,
      mensaje: texto,
      motivo,
    });
    if (!destinos.length) this.logger.warn('[agente] No hay teléfono de superadmin (SUPERADMIN_PHONE o usuario superAdmin) para escalar.');
    for (const tel of destinos) await this.whatsapp.sendMessage(tel, aviso, null, 'gopase').catch(() => false);
    await this.firebase
      .db()
      .ref(`${RAIZ}/casos`)
      .push({
        ts: new Date().toISOString(),
        chat: m.chatJid,
        // Dígitos del remitente: la consola responde al chat del número (un @lid sin teléfono no llega).
        telefono: String(m.telefono || '').replace(/\D/g, ''),
        usuario: String(usuario?.usuario || ''),
        conjunto: String(usuario?.conjunto || ''),
        motivo,
        mensaje: String(texto || '').slice(0, 500),
      })
      .catch(() => undefined);
  }

  private async pausar(jid: string): Promise<void> {
    if (!this.firebase.isEnabled()) return;
    await this.firebase.db().ref(`${RAIZ}/pausas/${this.chatKey(jid)}`).set(Date.now() + PAUSA_HUMANO_MS);
  }

  private async historial(ck: string): Promise<Turno[]> {
    const v = (await this.firebase.db().ref(`${RAIZ}/chats/${ck}`).get()).val();
    return Array.isArray(v) ? v : v && typeof v === 'object' ? (Object.values(v) as Turno[]) : [];
  }

  private async guardarTurnos(ck: string, nuevos: Turno[]): Promise<void> {
    const ref = this.firebase.db().ref(`${RAIZ}/chats/${ck}`);
    await ref
      .transaction((v: any) => {
        const prev: Turno[] = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [];
        return [...prev, ...nuevos.map((t) => ({ ...t, t: String(t.t).slice(0, 1000) }))].slice(-MAX_HISTORIAL);
      })
      .catch(() => undefined);
  }

  private async claveConjunto(conjunto: string): Promise<string> {
    if (!conjunto) return '';
    const s = await this.properties.getSecretsByConjunto(conjunto).catch(() => null);
    return String(s?.geminiKey || '').trim();
  }

  /** Teléfonos del superadmin: SUPERADMIN_PHONE y usuarios con rol superAdmin. */
  private async telefonosSuperAdmin(usuarios?: any[]): Promise<string[]> {
    const env = String(process.env.SUPERADMIN_PHONE || '').split(',').map(ult10).filter((t) => t.length === 10);
    const lista = usuarios || (await this.firebase.liveValues<any>('mirror/usuarios'));
    const deUsuarios = lista
      .filter((u) => String(u?.rol || '').toLowerCase().replace(/[\s_-]/g, '') === 'superadmin')
      .map((u) => ult10(u?.phone ?? u?.telefono))
      .filter((t) => t.length === 10);
    return [...new Set([...env, ...deUsuarios])];
  }

  /** Datos reales de quien escribe (solo los suyos). */
  private async contexto(u: any): Promise<ContextoAgente> {
    const conjunto = String(u.conjunto || '');
    const n = (x: unknown) => String(x ?? '').trim().toLowerCase();
    const c: ContextoAgente = { nombre: String(u.nombre || ''), rol: u._rol, conjunto, unidad: String(u.parcela || '') || undefined };
    const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos').catch(() => [] as any[]);
    const conj = conjuntos.find((x) => n(x?.nombre) === n(conjunto) || n(x?.id) === n(conjunto));

    if (u._rol === 'propietario' || u._rol === 'inquilino') {
      // La deuda y los pagos son de la unidad: para el inquilino, los de su propietario.
      const titular = u._rol === 'inquilino' && u.inquilino?.propietario ? String(u.inquilino.propietario) : String(u.usuario || '');
      const deudores = await this.payments.getDeudoresMora(conjunto).catch(() => null);
      if (deudores) {
        const d = deudores.find((x) => n(x.username) === n(titular));
        c.deuda = d ? { meses: d.meses.map((mm) => `${mm.mes} ${mm.anio}`), total: d.total } : { meses: [], total: 0 };
      }
      const pagos = await this.firebase.liveValues<any>('mirror/pagos').catch(() => [] as any[]);
      c.pagos = ultimosPagos(pagos, titular, 3);
      // Próximo mes por pagar (año actual y siguiente), calculado aquí para que la IA no lo deduzca.
      const anio = new Date().getFullYear();
      const estados = await Promise.all(
        [anio, anio + 1].map(async (a) => {
          // Tipo explícito (evita la unión MonthStatus[] | never[] en TS 5).
          const meses: Array<{ status: string }> = await this.payments.getUserMonths(titular, a).catch(() => []);
          return { anio: a, estados: meses.map((x) => x.status) };
        }),
      );
      c.proximoMes = proximoMesPorPagar(estados) || undefined;
      if (conj) {
        c.metodos = metodosPublicos(listaMetodos(conj)).map((mm: any) =>
          mm.tipo === 'breb'
            ? `Llave Bre-B ${mm.tipoLlave ? `(${mm.tipoLlave}) ` : ''}${mm.llave}`
            : `${mm.bancoNombre || mm.banco || 'Banco'} ${mm.tipoCuenta || ''} ${mm.numero || ''}`.replace(/\s+/g, ' ').trim(),
        );
      }
    }
    // Datos generales del conjunto: los puede consultar cualquier residente o admin del conjunto.
    if (conj) {
      const usuarios = await this.firebase.liveValues<any>('mirror/usuarios').catch(() => [] as any[]);
      const admin = contactoAdministracion(conj, usuarios);
      const titularU =
        u._rol === 'inquilino' && u.inquilino?.propietario
          ? usuarios.find((x) => n(x?.usuario) === n(u.inquilino.propietario)) || u
          : u;
      const zonas = await this.firebase.liveValues<any>('mirror/zonas_comunes').catch(() => [] as any[]);
      const cuota = u._rol === 'admin' ? Number(conj?.cuotaMonto) || 0 : Number(tarifaDeUsuario(conj, titularU).valor) || 0;
      const dias = Number(conj?.diasGraciaPropietario);
      c.infoConjunto = {
        direccion: String(conj?.direccion || '').trim() || undefined,
        // De la administración solo nombre y número de contacto.
        administrador: admin.nombre,
        contactoAdministracion: admin.telefono,
        cuota: cuota || undefined,
        diasGracia: Number.isFinite(dias) && dias > 0 ? dias : undefined,
        zonas: zonas
          .filter((z) => (n(z?.conjunto) === n(conjunto) || n(z?.conjunto) === n(conj?.id)) && z?.activo !== false)
          .map(textoZona)
          .filter(Boolean)
          .slice(0, 15),
      };
    }
    if (u._rol === 'admin') {
      const [pagos, deudores] = await Promise.all([
        this.firebase.liveValues<any>('mirror/pagos').catch(() => [] as any[]),
        this.payments.getDeudoresMora(conjunto).catch(() => [] as any[]),
      ]);
      const delConjunto = new Set(
        (await this.firebase.liveValues<any>('mirror/usuarios')).filter((x) => n(x?.conjunto) === n(conjunto)).map((x) => n(x?.usuario)),
      );
      const porConfirmar = pagos.filter(
        (p) => n(p?.estado) === 'pendiente' && (p?.conjunto ? n(p.conjunto) === n(conjunto) : delConjunto.has(n(p?.usuario))),
      ).length;
      // Tipo explícito: en TS 5 `reduce` sobre la unión (Deudor[] | any[]) pierde la sobrecarga genérica.
      const lista: Array<{ total?: unknown }> = deudores;
      const cartera = lista.reduce((s: number, d) => s + (Number(d.total) || 0), 0);
      c.admin = { pagosPorConfirmar: porConfirmar, deudores: lista.length, carteraTotal: cartera };
    }
    return c;
  }
}
