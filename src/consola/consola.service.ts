import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { listaMetodos } from '../cuota/cuota.rules';
import { estadoPublico, safeKey as safeKeyPasarela } from '../pasarelas/pasarelas.rules';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { fechaBucket } from '../whatsapp/sent-message.store';
import { diaColombia } from '../whatsapp/envio-limites.rules';
import { WSP_SESSION_ROOT, safeNodeKey } from '../whatsapp/firebase-auth-state';
import { estadoRecepcion } from '../whatsapp/eventos-global.rules';
import { BANDEJA_ROOT, normalizarMensajes } from '../whatsapp/bandeja-global.rules';
import { contactoAdministracion, MAX_HISTORIAL, msDeDiaEntre, PAUSA_HUMANO_MS, rolDe, Turno } from '../agente/agente.rules';
import { ActivityLogger } from '../activity-audit/core/activity-logger';
import { SessionTracker } from '../activity-audit/core/session-tracker';
import type { ErrorIssueSource } from '../activity-audit/core/ports';
import { ACTIVITY_LOGGER, ERROR_ISSUE_SOURCE, SESSION_TRACKER } from '../activity-audit/integrations/nest/activity-audit.tokens';
import {
  AjustesConsola,
  SesionResumen,
  alertasConjunto,
  armarAlertas,
  buscarConjunto,
  casosAbiertosPorChat,
  chatConsola,
  chatKey,
  claveChatValida,
  listarChats,
  entregasPublicas,
  estadoPlan,
  estadoWhatsappConjunto,
  ingresoActivo,
  listarCasos,
  normalizarAjustes,
  resumenEntregas,
  telefonoDeChat,
  validarAjustes,
  validarIngreso,
  validarRespuesta,
} from './consola.rules';

const AJUSTES_PATH = 'config/consola';
const INGRESOS_PATH = 'consola/ingresos';
const AGENTE = 'agente';
/** Clave de la sesión global en wsp_limites/conteo (session.key de la global). */
const CLAVE_GLOBAL = WhatsappService.DEFAULT_KEY;
/** Casos que se leen (los más recientes). */
const MAX_CASOS = 500;

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** Promesa con tope de tiempo: si no responde, `fallback`. */
function conTope<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(fallback);
      },
    );
  });
}

/**
 * Consola del superadmin: estado de conjuntos, WhatsApp, casos del agente,
 * ingresos como administrador y ajustes. Lee RTDB directamente (sin depender de
 * AgenteModule) para no crear dependencias circulares.
 */
@Injectable()
export class ConsolaService {
  private readonly logger = new Logger(ConsolaService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly whatsapp: WhatsappService,
    @Optional() @Inject(ACTIVITY_LOGGER) private readonly activity?: ActivityLogger,
    @Optional() @Inject(SESSION_TRACKER) private readonly sesiones?: SessionTracker,
    @Optional() @Inject(ERROR_ISSUE_SOURCE) private readonly issues?: ErrorIssueSource | null,
  ) {}

  private db() {
    return this.firebase.db();
  }

  private async val<T = any>(path: string): Promise<T | null> {
    if (!this.firebase.isEnabled()) return null;
    return (await this.db().ref(path).get()).val() as T | null;
  }

  // -------------------------------------------------------------------------
  // Ajustes
  // -------------------------------------------------------------------------

  async ajustes(): Promise<AjustesConsola> {
    return normalizarAjustes(await this.val(AJUSTES_PATH).catch(() => null));
  }

  async guardarAjustes(body: any): Promise<AjustesConsola> {
    this.exigirFirebase();
    const r = validarAjustes(body, await this.ajustes());
    if (!r.ok) throw new BadRequestException(r.motivo);
    await this.db().ref(AJUSTES_PATH).set(r.ajustes);
    return r.ajustes;
  }

  // -------------------------------------------------------------------------
  // WhatsApp
  // -------------------------------------------------------------------------

  /** Estado del número global (mismo formato en /resumen y /whatsapp). */
  async whatsappGlobal() {
    const s = this.whatsapp.saludGlobal();
    let enviosHoy: number | null = null;
    try {
      const v = await this.val<any>(`wsp_limites/conteo/${diaColombia()}/${CLAVE_GLOBAL}`);
      enviosHoy = v ? Number(v.total) || 0 : this.firebase.isEnabled() ? 0 : null;
    } catch {
      enviosHoy = null;
    }
    return {
      conectado: s.conectado,
      numero: this.whatsapp.numeroGlobal(),
      ultimoPrivado: Number.isFinite(s.ultimoPrivado) && s.ultimoPrivado > 0 ? s.ultimoPrivado : null,
      caidasUltimaHora: s.caidas.length,
      enviosHoy,
    };
  }

  /** Pantalla del WhatsApp global: estado, salud, agente y registro de conexión. */
  async whatsappGlobalDetalle() {
    const [base, ajustes, eventos] = await Promise.all([
      this.whatsappGlobal(),
      this.ajustes(),
      this.whatsapp.eventosDelGlobal().catch(() => []),
    ]);
    const d = this.whatsapp.detalleGlobal();
    const salud = this.whatsapp.saludGlobal();
    const ahora = Date.now();
    const msSinChatsDeDia = msDeDiaEntre(salud.ultimoPrivado, ahora);
    return {
      ...base,
      fallosDescifradoHora: salud.fallosDescifrado.length,
      horasDeDiaSinChats: Math.round((msSinChatsDeDia / 3_600_000) * 10) / 10,
      recepcion: estadoRecepcion({
        conectado: base.conectado,
        msSinChatsDeDia,
        umbralMsDia: ajustes.alertaSinMensajesH * 3_600_000,
        fallosUltimaHora: salud.fallosDescifrado.length,
      }),
      conectadoDesde: d.conectadoDesde,
      version: d.version,
      topeDia: d.topeDia,
      esperandoQr: d.esperandoQr,
      agenteActivo: ajustes.agenteActivo,
      eventos: eventos.slice(0, 30),
    };
  }

  private async entregasDeHoy() {
    return this.whatsapp.listarEntregas(fechaBucket(Date.now())).catch(() => []);
  }

  async whatsappDetalle() {
    const [global, entregas, conjuntos] = await Promise.all([
      this.whatsappGlobal(),
      this.entregasDeHoy(),
      this.firebase.isEnabled() ? this.firebase.liveValues<any>('mirror/conjuntos').catch(() => []) : Promise.resolve([]),
    ]);
    const nombrePorKey = new Map<string, string>();
    for (const c of conjuntos) if (c?.nombre) nombrePorKey.set(norm(c.nombre), String(c.nombre));
    const sesiones = this.whatsapp.resumenSesiones().map((s) => ({
      conjunto: nombrePorKey.get(s.key) || s.key,
      key: s.key,
      conectado: s.conectado,
      esperandoQr: s.esperandoQr,
      lecturaPagos: s.lecturaPagos,
    }));
    return { global, sesiones, entregas: entregasPublicas(entregas, 100) };
  }

  /** ¿El conjunto tiene credenciales de WhatsApp guardadas? Devuelve su `updatedAt` (ISO) o null. */
  private async credencialesConjunto(nombre: string): Promise<string | null> {
    const key = norm(nombre);
    if (!key || !this.firebase.isEnabled()) return null;
    const node = safeNodeKey(`session:${key}`);
    const v = await this.db().ref(`${WSP_SESSION_ROOT}/${node}/updatedAt`).get().then((s) => s.val()).catch(() => null);
    return v ? String(v) : null;
  }

  // -------------------------------------------------------------------------
  // Resumen
  // -------------------------------------------------------------------------

  async resumen() {
    this.exigirFirebase();
    const ahora = Date.now();
    const [conjuntos, usuarios, planes, ajustes, global, entregas, casos, logins, errores, pasarelas] = await Promise.all([
      this.firebase.liveValues<any>('mirror/conjuntos').catch(() => [] as any[]),
      this.firebase.liveValues<any>('mirror/usuarios').catch(() => [] as any[]),
      this.firebase.liveValues<any>('mirror/planes').catch(() => [] as any[]),
      this.ajustes(),
      this.whatsappGlobal(),
      this.entregasDeHoy(),
      this.casos('abiertos').catch(() => []),
      this.ultimosIngresos(),
      this.erroresRecientes(),
      this.firebase.db().ref('pasarelasConjunto').get().then((x) => (x.exists() ? x.val() : {})).catch(() => ({} as Record<string, any>)),
    ]);
    const planPorId = new Map<string, string>();
    for (const p of planes) if (p?.id) planPorId.set(String(p.id), String(p.nombre || '').trim());
    const sesionPorKey = new Map<string, SesionResumen>(this.whatsapp.resumenSesiones().map((s) => [s.key, s]));
    const hoy = new Date(ahora);

    const lista = await Promise.all(
      conjuntos
        .filter((c) => c && (c.id || c.nombre) && c.eliminado !== true)
        .map(async (c) => {
          const nombre = String(c.nombre || c.id || '');
          const plan = estadoPlan(c, c.planId ? planPorId.get(String(c.planId)) || null : null, hoy);
          const creds = await this.credencialesConjunto(nombre);
          const sesion = sesionPorKey.get(norm(nombre)) || null;
          const wsp = estadoWhatsappConjunto(sesion, !!creds);
          const contacto = contactoAdministracion(c, usuarios);
          const admins = this.adminsDe(c, usuarios);
          const ultimo = admins
            .map((u) => logins.get(u))
            .filter((x): x is number => typeof x === 'number' && x > 0)
            .sort((a, b) => b - a)[0];
          const tieneAdmin = !!(contacto.nombre || contacto.telefono || admins.length);
          // Regla: el conjunto debe tener un método de recaudo activo o una pasarela.
          const regPasarela = (pasarelas as Record<string, any>)?.[safeKeyPasarela(String(c.id || '').trim() || nombre)];
          const tieneMedioPago =
            listaMetodos(c).some((m) => m && m.activo !== false) || estadoPublico(regPasarela).activa;
          return {
            id: String(c.id || nombre),
            nombre,
            ciudad: String(c.ciudad || '').trim() || null,
            unidades: Number(c.unidades) > 0 ? Number(c.unidades) : null,
            plan,
            whatsapp: {
              estado: wsp,
              // Última vez que la sesión guardó credenciales (señal de actividad del número). null si nunca vinculó.
              ultimaConexion: creds,
            },
            admin: {
              nombre: contacto.nombre || null,
              telefono: contacto.telefono || null,
              ultimoIngreso: ultimo ? new Date(ultimo).toISOString() : null,
            },
            sinMedioPago: !tieneMedioPago,
            alertas: alertasConjunto({ plan, whatsapp: wsp, tieneAdmin, tieneMedioPago }),
          };
        }),
    );
    lista.sort((a, b) => b.alertas.length - a.alertas.length || a.nombre.localeCompare(b.nombre));

    const entregasHoy = resumenEntregas(entregas);
    const alertas = armarAlertas({
      ahora,
      ajustes,
      global,
      entregas: entregasHoy,
      casosAbiertos: casos.length,
      conjuntos: lista.map((c) => ({ id: c.id, nombre: c.nombre, plan: c.plan, whatsapp: c.whatsapp.estado })),
      errores,
    });
    return {
      generadoEn: new Date(ahora).toISOString(),
      conjuntos: lista,
      whatsappGlobal: global,
      entregasHoy,
      casosAbiertos: casos.length,
      alertas,
    };
  }

  /** Usuarios administradores del conjunto (en minúscula): adminUsuario + usuarios con rol admin. */
  private adminsDe(conj: any, usuarios: any[]): string[] {
    const set = new Set<string>();
    if (conj?.adminUsuario) set.add(norm(conj.adminUsuario));
    for (const u of usuarios) {
      if (!u || u.eliminado === true || rolDe(u) !== 'admin') continue;
      if (norm(u.conjunto) === norm(conj?.nombre) || (!!conj?.id && norm(u.conjunto) === norm(conj.id))) set.add(norm(u.usuario));
    }
    set.delete('');
    return [...set];
  }

  /** Último inicio de sesión por usuario (activity-audit). Vacío si la auditoría está apagada. */
  private async ultimosIngresos(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!this.sesiones) return out;
    const lista = await conTope(this.sesiones.listSummaries({ limit: 1000 }), 5000, []);
    for (const s of lista) {
      const t = s?.ultimoInicioSesion instanceof Date ? s.ultimoInicioSesion.getTime() : 0;
      if (s?.usuario && t > 0) out.set(norm(s.usuario), t);
    }
    return out;
  }

  /** Errores técnicos sin resolver en producción (24 h). null si Sentry no está configurado o no responde. */
  private async erroresRecientes(): Promise<{ total: number; graves: number } | null> {
    if (!this.issues) return null;
    const r = await conTope(
      this.issues.list({ ambiente: 'prod', periodo: '24h', estado: 'unresolved', limit: 100 }).then((x) => x as any),
      5000,
      null as any,
    );
    if (!r || !Array.isArray(r.issues)) return null;
    return { total: r.issues.length, graves: r.issues.filter((i: any) => i?.level === 'fatal').length };
  }

  // -------------------------------------------------------------------------
  // Casos del agente
  // -------------------------------------------------------------------------

  async casos(estado: 'abiertos' | 'todos' = 'abiertos') {
    if (!this.firebase.isEnabled()) return [];
    const [casos, pausas] = await Promise.all([
      this.db().ref(`${AGENTE}/casos`).orderByKey().limitToLast(MAX_CASOS).get().then((s) => s.val()),
      this.val<Record<string, unknown>>(`${AGENTE}/pausas`),
    ]);
    return listarCasos(casos, pausas, estado);
  }

  private async caso(id: string): Promise<any> {
    this.exigirFirebase();
    if (!/^[^.#$/\[\]]{1,64}$/.test(String(id || ''))) throw new NotFoundException('Caso no encontrado.');
    const v = await this.val(`${AGENTE}/casos/${id}`);
    if (!v || typeof v !== 'object') throw new NotFoundException('Caso no encontrado.');
    return v;
  }

  async responderCaso(id: string, body: any, quien: string): Promise<{ ok: boolean; motivo?: string }> {
    const v = validarRespuesta(body?.texto);
    if (!v.ok) throw new BadRequestException(v.motivo);
    const caso = await this.caso(id);
    const chat = String(caso.chat || '');
    if (!chat) return { ok: false, motivo: 'El caso no tiene chat.' };
    const telefono = String(caso.telefono || '').replace(/\D/g, '') || telefonoDeChat(chat);
    if (chat.endsWith('@lid') && telefono.length < 10) {
      return { ok: false, motivo: 'Este caso no guardó el teléfono y el chat es @lid: el mensaje no llegaría. Responde desde el teléfono de GoPase.' };
    }
    if (!this.whatsapp.saludGlobal().conectado) return { ok: false, motivo: 'El WhatsApp global no está conectado.' };
    const enviado = await this.whatsapp.responderGlobal(chat, v.texto, telefono || undefined, { autor: 'h', por: quien }).catch(() => false);
    if (!enviado) return { ok: false, motivo: 'No se pudo enviar el mensaje por el WhatsApp global.' };

    const ck = chatKey(chat);
    const ahora = Date.now();
    await this.agregarTurno(ck, { r: 'h', t: v.texto, ts: ahora });
    // Atiende una persona: la pausa del agente sigue (y se renueva).
    await this.db()
      .ref(`${AGENTE}/pausas/${ck}`)
      .transaction((p: any) => Math.max(Number(p) || 0, ahora + PAUSA_HUMANO_MS))
      .catch(() => undefined);
    await this.db()
      .ref(`${AGENTE}/casos/${id}`)
      .update({ estado: 'respondido', respondidoEn: new Date(ahora).toISOString(), respondidoPor: quien })
      .catch((e) => this.logger.warn(`[consola] No se pudo marcar el caso como respondido: ${e?.message}`));
    return { ok: true };
  }

  async devolverCaso(id: string, quien: string): Promise<{ ok: true }> {
    const caso = await this.caso(id);
    const ck = chatKey(String(caso.chat || ''));
    if (ck) await this.db().ref(`${AGENTE}/pausas/${ck}`).remove();
    await this.db()
      .ref(`${AGENTE}/casos/${id}`)
      .update({ estado: 'devuelto', devueltoEn: new Date().toISOString(), devueltoPor: quien });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Bandeja de chats del WhatsApp global
  // -------------------------------------------------------------------------

  /** ¿El agente responde? (ajuste de la consola y variable AGENTE_GOPASE). */
  private async agenteResponde(): Promise<boolean> {
    if (String(process.env.AGENTE_GOPASE || '').toLowerCase() === 'off') return false;
    return (await this.ajustes()).agenteActivo;
  }

  private async contextoChats() {
    const [usuarios, pausas, casos, agenteActivo] = await Promise.all([
      this.firebase.liveValues<any>('mirror/usuarios').catch(() => [] as any[]),
      this.val<Record<string, unknown>>(`${AGENTE}/pausas`).catch(() => null),
      this.db().ref(`${AGENTE}/casos`).orderByKey().limitToLast(MAX_CASOS).get().then((x) => x.val()).catch(() => null),
      this.agenteResponde(),
    ]);
    return { usuarios: usuarios || [], pausas, casos, abiertos: casosAbiertosPorChat(casos), agenteActivo };
  }

  async chats() {
    if (!this.firebase.isEnabled()) return [];
    const [metas, ctx] = await Promise.all([this.val<Record<string, any>>(`${BANDEJA_ROOT}/meta`), this.contextoChats()]);
    return listarChats(metas, ctx);
  }

  private async metaChat(id: string): Promise<any> {
    this.exigirFirebase();
    if (!claveChatValida(id)) throw new NotFoundException('Chat no encontrado.');
    const meta = await this.val(`${BANDEJA_ROOT}/meta/${id}`);
    if (!meta || typeof meta !== 'object' || !(meta as any).jid) throw new NotFoundException('Chat no encontrado.');
    return meta;
  }

  /** Un chat con sus mensajes. Si la bandeja aún no tiene mensajes, se muestra el historial del agente. */
  async chat(id: string) {
    const meta = await this.metaChat(id);
    const [msgs, turnos, ctx] = await Promise.all([
      this.val(`${BANDEJA_ROOT}/msgs/${id}`),
      this.val(`${AGENTE}/chats/${id}`),
      this.contextoChats(),
    ]);
    let mensajes = normalizarMensajes(msgs);
    if (!mensajes.length) mensajes = normalizarMensajes(turnos);
    return { ...chatConsola(id, meta, ctx), mensajes };
  }

  /** Responde desde la consola: pausa el agente en ese chat y cierra sus casos abiertos. */
  async responderChat(id: string, body: any, quien: string): Promise<{ ok: boolean; motivo?: string }> {
    const v = validarRespuesta(body?.texto);
    if (!v.ok) throw new BadRequestException(v.motivo);
    const meta = await this.metaChat(id);
    const jid = String(meta.jid);
    const telefono = String(meta.telefono || '').replace(/\D/g, '') || telefonoDeChat(jid);
    if (jid.endsWith('@lid') && telefono.length < 10) {
      return { ok: false, motivo: 'Este chat no tiene el teléfono y el mensaje no llegaría. Responde desde el teléfono de GoPase.' };
    }
    if (!this.whatsapp.saludGlobal().conectado) return { ok: false, motivo: 'El WhatsApp global no está conectado.' };
    const enviado = await this.whatsapp.responderGlobal(jid, v.texto, telefono || undefined, { autor: 'h', por: quien }).catch(() => false);
    if (!enviado) return { ok: false, motivo: 'No se pudo enviar el mensaje por el WhatsApp global.' };

    const ahora = Date.now();
    await this.agregarTurno(id, { r: 'h', t: v.texto, ts: ahora });
    await this.pausarChat(id, ahora);
    await this.cerrarCasosDelChat(id, { estado: 'respondido', respondidoEn: new Date(ahora).toISOString(), respondidoPor: quien });
    return { ok: true };
  }

  /** «Tomar el chat»: el agente deja de responder ahí por PAUSA_HUMANO_MS. */
  async tomarChat(id: string): Promise<{ ok: true; pausadoHasta: number }> {
    await this.metaChat(id);
    const hasta = await this.pausarChat(id, Date.now());
    return { ok: true, pausadoHasta: hasta };
  }

  /** «Devolver al agente»: quita la pausa y marca los casos abiertos como devueltos. */
  async devolverChat(id: string, quien: string): Promise<{ ok: true }> {
    await this.metaChat(id);
    await this.db().ref(`${AGENTE}/pausas/${id}`).remove();
    await this.cerrarCasosDelChat(id, { estado: 'devuelto', devueltoEn: new Date().toISOString(), devueltoPor: quien });
    return { ok: true };
  }

  private async pausarChat(id: string, ahora: number): Promise<number> {
    const hasta = ahora + PAUSA_HUMANO_MS;
    await this.db()
      .ref(`${AGENTE}/pausas/${id}`)
      .transaction((p: any) => Math.max(Number(p) || 0, hasta))
      .catch(() => undefined);
    return hasta;
  }

  private async cerrarCasosDelChat(id: string, cambios: Record<string, string>): Promise<void> {
    const casos = await this.db().ref(`${AGENTE}/casos`).orderByKey().limitToLast(MAX_CASOS).get().then((x) => x.val()).catch(() => null);
    const updates: Record<string, unknown> = {};
    for (const [cid, c] of Object.entries<any>(casos || {})) {
      const e = String(c?.estado || '');
      if (e === 'respondido' || e === 'devuelto' || chatKey(c?.chat) !== id) continue;
      for (const [k, v] of Object.entries(cambios)) updates[`${cid}/${k}`] = v;
    }
    if (Object.keys(updates).length) await this.db().ref(`${AGENTE}/casos`).update(updates).catch(() => undefined);
  }

  private async agregarTurno(ck: string, turno: Turno): Promise<void> {
    await this.db()
      .ref(`${AGENTE}/chats/${ck}`)
      .transaction((v: any) => {
        const prev: Turno[] = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : [];
        return [...prev, { ...turno, t: String(turno.t).slice(0, 1000) }].slice(-MAX_HISTORIAL);
      })
      .catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Ingresos como administrador
  // -------------------------------------------------------------------------

  async registrarIngreso(body: any, quien: string, meta: { ip?: string; userAgent?: string }): Promise<{ ok: true; id: string }> {
    this.exigirFirebase();
    const ajustes = await this.ajustes();
    const v = validarIngreso(body, ajustes.pedirMotivo);
    if (!v.ok) throw new BadRequestException(v.motivo);
    const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos');
    const conj = buscarConjunto(conjuntos, v.conjunto);
    if (!conj) throw new NotFoundException('Conjunto no encontrado.');
    const nombre = String(conj.nombre || conj.id);
    const ts = new Date().toISOString();
    const ref = this.db().ref(INGRESOS_PATH).push();
    await ref.set({ ts, usuario: quien, conjunto: nombre, conjuntoId: String(conj.id || ''), motivo: v.motivo });

    // Auditoría del conjunto con el usuario real. El monitoreo descarta al
    // superadmin (skipUsuarios); `forzar` hace que el ingreso sí quede.
    const ok = await this.activity
      ?.logAwait({
        vista: 'Consola · Ingreso como administrador',
        usuario: quien,
        forzar: true,
        conjunto: nombre,
        detalle: { accion: 'ingreso_admin', superadmin: quien, motivo: v.motivo || null, ingresoId: ref.key },
        meta: { ip: meta.ip, userAgent: meta.userAgent },
      })
      .catch(() => false);
    if (ok === false) this.logger.warn(`[consola] No se pudo auditar el ingreso ${ref.key} a ${nombre}.`);

    if (ajustes.avisarAdmin) {
      const tel = contactoAdministracion(conj, await this.firebase.liveValues<any>('mirror/usuarios').catch(() => [])).telefono;
      if (tel) {
        const texto =
          `ℹ️ *GoPase*\nSoporte de GoPase entró a la administración de *${nombre}*` +
          (v.motivo ? ` para: ${v.motivo}.` : '.') +
          `\nQueda registrado en el historial del conjunto.`;
        this.whatsapp.sendMessage(tel, texto, nombre, 'gopase').catch(() => false);
      }
    }
    return { ok: true, id: String(ref.key) };
  }

  async salirIngreso(id: string, quien: string): Promise<{ ok: true }> {
    this.exigirFirebase();
    if (!/^[^.#$/\[\]]{1,64}$/.test(String(id || ''))) throw new NotFoundException('Ingreso no encontrado.');
    const ref = this.db().ref(`${INGRESOS_PATH}/${id}`);
    const v = (await ref.get()).val();
    if (!v) throw new NotFoundException('Ingreso no encontrado.');
    const salioEn = new Date().toISOString();
    if (!v.salioEn) await ref.update({ salioEn });
    this.activity?.log({
      vista: 'Consola · Salida del modo administrador',
      usuario: quien,
      forzar: true,
      conjunto: String(v.conjunto || ''),
      detalle: { accion: 'salida_admin', superadmin: quien, ingresoId: id },
    });
    return { ok: true };
  }

  async ingresos(conjunto?: string) {
    if (!this.firebase.isEnabled()) return [];
    const ajustes = await this.ajustes();
    const filtro = norm(conjunto);
    // Sin filtro, los 20 más recientes; con filtro se lee más para quedarse con 20 del conjunto.
    const snap = await this.db().ref(INGRESOS_PATH).orderByKey().limitToLast(filtro ? 500 : 20).get();
    const ahora = Date.now();
    return Object.entries<any>(snap.val() || {})
      .filter(([, v]) => v && (!filtro || norm(v.conjunto) === filtro || norm(v.conjuntoId) === filtro))
      .map(([id, v]) => ({
        id,
        ts: String(v.ts || ''),
        usuario: String(v.usuario || ''),
        conjunto: String(v.conjunto || ''),
        motivo: String(v.motivo || ''),
        salioEn: v.salioEn ? String(v.salioEn) : null,
        activo: ingresoActivo(v, ajustes.expiraModoAdminMin, ahora),
      }))
      .sort((a, b) => (b.id > a.id ? 1 : -1))
      .slice(0, 20);
  }

  private exigirFirebase() {
    if (!this.firebase.isEnabled()) throw new BadRequestException('Servicio no disponible.');
  }
}
