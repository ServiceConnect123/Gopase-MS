import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import * as Baileys from '@whiskeysockets/baileys';
import makeWASocket, {
  DisconnectReason,
  WASocket,
  downloadMediaMessage,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { monitorEventLoopDelay } from 'perf_hooks';
import * as qrcodeTerminal from 'qrcode-terminal';
import * as QRCode from 'qrcode';
import pino from 'pino';
import NodeCache from 'node-cache';
import { FirebaseService } from '../firebase/firebase.service';
import { AutorBandeja, BANDEJA_ROOT, MensajeBandeja, agregarMensajes, claveChat, metaTras } from './bandeja-global.rules';
import {
  clearFirebaseSession,
  safeNodeKey,
  useFirebaseAuthState,
  WSP_SESSION_ROOT,
} from './firebase-auth-state';
import { Entrega, SentMessageStore } from './sent-message.store';
import { SessionLock } from './session-lock';
import { parseWaVersion, resolverWaVersion, WaVersion } from './wa-version';
import { dividirRespuesta, PAUSA_ENTRE_BURBUJAS_MS, tiempoEscritura } from '../agente/humano.rules';
import { agregarEvento, EventoGlobal, normalizarEventos, textoEvento, tipoCierre, TipoEventoGlobal } from './eventos-global.rules';
import { TemporalesPorChat, expiracionDe } from './temporales';
import { CanalWsp, sesionesCandidatas } from './remitente.rules';
import {
  ContadorDia,
  diaColombia,
  esMasivo,
  LIMITES_BASE,
  limitesDeSesion,
  numeroEnv,
  puedeEnviarHoy,
} from './envio-limites.rules';

export type { CanalWsp } from './remitente.rules';
import {
  MensajeConImagen,
  OrigenImagen,
  desenvolver,
  imagenCitada,
  imagenDe,
  textoDe,
} from '../pagos-whatsapp/pagos-wsp.imagen';
import { pareceAvisoDePago } from '../pagos-whatsapp/pagos-wsp.induccion';
import { parsearMensajeLibre } from '../pagos-whatsapp/pagos-wsp.parser';

/**
 * Teléfono (JID @s.whatsapp.net) de quien escribe, cuando el chat llega por LID.
 * Baileys 7 lo trae en `remoteJidAlt` / `participantAlt`; Baileys 6 lo traía en
 * `senderPn` / `participantPn` (se dejan por compatibilidad).
 */
function pnDeClave(key: any, grupo = false): string {
  const k = key || {};
  const candidatos = grupo
    ? [k.participantAlt, k.participantPn, k.remoteJidAlt, k.senderPn]
    : [k.remoteJidAlt, k.senderPn, k.participantAlt, k.participantPn];
  for (const c of candidatos) {
    const v = String(c || '');
    if (/@s\.whatsapp\.net$/.test(v)) return v;
  }
  return '';
}

/** Última versión de WhatsApp Web que funcionó (la usa una instancia nueva si no puede consultarla). */
const WA_VERSION_RTDB = 'config/wa_version';
/** Registro de conexión del número global (consola del superadmin). */
const EVENTOS_GLOBAL_RTDB = 'consola/wsp_global/eventos';
/** Último chat privado recibido por el número global (sobrevive a los deploys). */
const ULTIMO_PRIVADO_RTDB = 'consola/wsp_global/ultimoPrivado';
/** Respaldo si tampoco hay una guardada: vigente el 6-dic-2026 (la del paquete da 405). */
const WA_VERSION_RESPALDO: WaVersion = [2, 3000, 1057620564];

/**
 * libsignal (dependencia de Baileys) imprime con console.error un stack completo
 * por cada mensaje entrante que no logra descifrar ("Bad MAC"). Son esperables
 * (WhatsApp reintenta y renegocia la sesión) pero inundan los logs de Render y
 * escribir a stdout de forma síncrona también cuesta. Se descartan y se resumen
 * en una sola línea por minuto.
 */
let signalNoiseCount = 0;
const originalConsoleError = console.error.bind(console);
console.error = (...args: any[]) => {
  const first = typeof args[0] === 'string' ? args[0] : '';
  if (
    first.startsWith('Session error:') ||
    first.startsWith('Failed to decrypt message with any known session')
  ) {
    signalNoiseCount++;
    return;
  }
  originalConsoleError(...args);
};
/**
 * libsignal también imprime con console.info/console.log el objeto COMPLETO de
 * la sesión al cerrarla o abrirla ("Closing session: SessionEntry {...}"),
 * incluidas las llaves privadas. No deben quedar en los logs de Render: se
 * descartan y solo se cuenta cuántas sesiones se renegociaron (si sube mucho,
 * los destinatarios están viendo "Esperando este mensaje").
 */
let sesionesRenegociadas = 0;
const PREFIJOS_SESION = ['Closing session', 'Closing open session', 'Opening session', 'Removing old closed session', 'Session already closed', 'Session already open', 'Migrating session'];
const filtrarSesion = (original: (...a: any[]) => void) => (...args: any[]) => {
  const first = typeof args[0] === 'string' ? args[0] : '';
  if (PREFIJOS_SESION.some((p) => first.startsWith(p))) {
    if (first.startsWith('Closing')) sesionesRenegociadas++;
    return;
  }
  original(...args);
};
console.info = filtrarSesion(console.info.bind(console));
console.log = filtrarSesion(console.log.bind(console));
console.warn = filtrarSesion(console.warn.bind(console));

setInterval(() => {
  if (sesionesRenegociadas > 0) {
    new Logger('libsignal').log(`${sesionesRenegociadas} sesiones de cifrado renegociadas en el último minuto.`);
    sesionesRenegociadas = 0;
  }
  if (signalNoiseCount > 0) {
    new Logger('libsignal').warn(
      `${signalNoiseCount} mensajes entrantes no se pudieron descifrar (Bad MAC) en el último minuto.`,
    );
    signalNoiseCount = 0;
  }
}, 60_000).unref();

/**
 * Medidor del event loop: si algo síncrono (serialización, descifrado) lo
 * bloquea, todas las peticiones HTTP esperan. Se reporta solo cuando el p99 del
 * último minuto supera 200 ms, para poder confirmarlo en los logs de Render.
 */
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
/** Memoria del proceso en MB, para los logs. */
export function memSummary(): string {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1048576);
  return `rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}MB external=${mb(m.external)}MB`;
}
let minutes = 0;
setInterval(() => {
  const p99 = loopDelay.percentile(99) / 1e6;
  const max = loopDelay.max / 1e6;
  const rssMb = process.memoryUsage().rss / 1048576;
  minutes++;
  if (p99 > 200) {
    new Logger('EventLoop').warn(
      `Event loop bloqueado: p99=${Math.round(p99)}ms, max=${Math.round(max)}ms (último minuto). ${memSummary()}`,
    );
  } else if (rssMb > 400) {
    // Render Starter = 512 MB: por encima de ~400 MB el contenedor está cerca
    // de que lo maten por memoria.
    new Logger('Memoria').warn(`Memoria alta: ${memSummary()}`);
  } else if (minutes % 5 === 0) {
    new Logger('Memoria').log(memSummary());
  }
  loopDelay.reset();
}, 60_000).unref();

/**
 * Representa una sesión de WhatsApp vinculada (una por conjunto, más una
 * sesión por defecto retrocompatible).
 */
interface WhatsappSession {
  /** Clave lógica de la sesión (nombre del conjunto normalizado, o DEFAULT). */
  key: string;
  /** Clave de persistencia (nodo RTDB: `session` o `session:<key>`). */
  sessionKey: string;
  sock: WASocket | null;
  ready: boolean;
  /** Último QR crudo emitido por Baileys, o null si ya está conectado. */
  currentQr: string | null;
  clearSession: (() => Promise<void>) | null;
  flushSession: (() => Promise<void>) | null;
  connecting: boolean;
  consecutiveFailures: number;
  /**
   * Vinculación por CÓDIGO (pairing code) en vez de QR. Cuando `usePairing` es
   * true y la sesión aún no está registrada, al conectar se solicita a WhatsApp
   * un código de 8 caracteres para `pairingPhone` en lugar de esperar el QR.
   */
  usePairing: boolean;
  /** Teléfono (solo dígitos, formato internacional) para el pairing code. */
  pairingPhone: string | null;
  /** Último código de emparejamiento emitido (8 caracteres) o null. */
  pairingCode: string | null;
  /**
   * Sesión apagada a propósito (unlink, o restauración automática que resultó
   * no estar vinculada). Con true, el handler de cierre NO reconecta: antes,
   * tras un unlink el socket viejo reconectaba solo y quedaba emitiendo QR.
   */
  stopped: boolean;
  /**
   * Reconexión automática al arrancar el proceso. Si en vez de conectar emite
   * un QR (la sesión no estaba vinculada), se apaga en lugar de quedarse
   * generando QR indefinidamente.
   */
  autoRestore: boolean;
  /** Esta instancia tiene el candado de la sesión (ver `SessionLock`). */
  lockHeld: boolean;
  /** Esperando a que otra instancia libere el candado. */
  waitingLock: boolean;
  /** Reintento programado mientras se espera el candado. */
  lockTimer: NodeJS.Timeout | null;
}

/** Resultado detallado de un envío (para la cola y los reportes). */
export interface SendResult {
  ok: boolean;
  /** Motivo del fallo: sin sesión lista, número inválido, sin WhatsApp o error. */
  reason?: 'sin_sesion' | 'numero_invalido' | 'sin_whatsapp' | 'texto_vacio' | 'tope' | 'error';
  error?: string;
  /** Id del mensaje en WhatsApp (para consultar su estado de entrega). */
  messageId?: string;
}

/** Mensaje entrante permitido (grupo configurado o chat directo) para quien lo escucha. */
export interface MensajeEntrante {
  /** Nombre del conjunto dueño de la sesión. */
  conjunto: string;
  /** Clave de la sesión que lo recibió. */
  sesion: string;
  id: string;
  /** Clave del mensaje (para reaccionar). */
  clave: any;
  esGrupo: boolean;
  chatJid: string;
  /** JID del remitente (respuesta privada). */
  responderA: string;
  /** Teléfono del remitente (dígitos), si WhatsApp lo expone. */
  telefono: string;
  texto: string;
  /** Imagen adjunta (comprobante), si la hay. */
  imagen: Buffer | null;
  /** De dónde salió la imagen: pie de foto, mensaje citado o foto anterior. */
  imagenOrigen?: OrigenImagen;
}

/** Mensaje sin #pago que parece un pago (foto o texto): solo metadatos, nada descargado. */
/** Mensaje privado al número GLOBAL de GoPase (lo atiende el agente). */
export interface MensajeAgente {
  chatJid: string;
  /** Teléfono del remitente (dígitos), si WhatsApp lo expone. */
  telefono: string;
  texto: string;
  tieneImagen: boolean;
  /** Nombre de perfil de WhatsApp (pushName). */
  nombre: string;
}

export interface MensajeSinPago {
  conjunto: string;
  esGrupo: boolean;
  chatJid: string;
  /** JID del remitente (respuesta privada). */
  responderA: string;
  /** Teléfono del remitente (dígitos), si WhatsApp lo expone. */
  telefono: string;
  tipo: 'imagen' | 'texto';
}

/**
 * Maneja la conexión con WhatsApp usando Baileys, con MULTI-SESIÓN por conjunto.
 *
 * - Cada conjunto puede vincular su propio número; las notificaciones de ese
 *   conjunto salen desde su sesión. Existe además una sesión por defecto
 *   (clave DEFAULT_KEY) retrocompatible con el comportamiento global anterior.
 * - Cada sesión persiste en la hoja wsp_session en su propia fila:
 *   `session` (por defecto) o `session:<conjunto>`.
 * - Muestra el QR por consola y lo expone vía getQr(conjunto) para HTTP.
 * - Reconecta automáticamente salvo logout; permite relogin(conjunto).
 */
@Injectable()
export class WhatsappService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);

  /**
   * Lectura de mensajes (pagos por WhatsApp). Por defecto NADA se descifra (ver
   * ackIncomingWithoutDecrypt). Solo los conjuntos que lo activan descifran su
   * grupo configurado y/o sus chats directos, con un cortacircuitos por minuto.
   */
  private readonly lectura = new Map<string, { conjunto: string; grupos: Set<string>; chats: boolean }>();
  private manejadorEntrantes: ((m: MensajeEntrante) => Promise<void>) | null = null;
  private manejadorSinPago: ((m: MensajeSinPago) => Promise<void>) | null = null;
  /** Duración de mensajes temporales por chat (para responder igual). */
  private readonly temporales = new TemporalesPorChat();
  /** Agente de GoPase: mensajes privados al número global. */
  private manejadorAgente: ((m: MensajeAgente) => Promise<void>) | null = null;
  /** Salud del número global: último chat privado recibido y caídas recientes (ver `saludGlobal`). */
  private ultimoPrivadoGlobal = Date.now();
  private caidasGlobal: number[] = [];
  /** Chats privados al número global que no se pudieron descifrar (ms). */
  private fallosDescifradoGlobal: number[] = [];
  /** Desde cuándo está conectado el número global (0 = no conectado). */
  private conectadoDesdeGlobal = 0;
  /** Registro de conexión del número global, más reciente primero. */
  private eventosGlobal: EventoGlobal[] = [];
  private eventosGlobalCargados = false;
  private eventosGlobalTimer: NodeJS.Timeout | null = null;
  /** Tras «Reiniciar conexión» desde GoPase, el cierre que provoca no se anota como caída. */
  private cierreGlobalEsperadoHasta = 0;

  /** Fotos sin #pago recientes (solo referencia, en memoria, 5 min) por si el #pago llega aparte. */
  /** Comprobantes sin pie que esperan el texto del remitente (unidad, mes). */
  private readonly comprobantesPendientes = new Map<string, { timer: ReturnType<typeof setTimeout>; procesar: (texto: string) => Promise<void> }>();
  /** Cuánto espera un comprobante sin pie el texto que lo describe. */
  static readonly ESPERA_TEXTO_MS = Math.max(5_000, Number(process.env.WSP_ESPERA_TEXTO_MS) || 45_000);
  private readonly contadorLectura = new Map<string, { inicio: number; n: number }>();
  /** Exceso de mensajes: se encolan y se leen a ritmo limitado (no se descartan). */
  private readonly colasLectura = new Map<string, { nodos: any[]; timer: NodeJS.Timeout | null }>();
  /** Descartados por cola llena, pendientes de anotar como aviso para el admin. */
  private readonly descartesPendientes = new Map<string, { conjunto: string; n: number }>();
  private descartesTimer: NodeJS.Timeout | null = null;
  /** Edad máxima de un mensaje del grupo de pagos para registrarlo (por defecto 6 h). */
  static readonly LECTURA_MAX_EDAD_MS = Math.max(30 * 60_000, Number(process.env.WSP_LECTURA_MAX_EDAD_MIN || 360) * 60_000);
  private static readonly LECTURA_MAX_MIN = Math.max(5, Number(process.env.WSP_LECTURA_MAX_MIN) || 40);
  private static readonly LECTURA_MAX_COLA = Math.max(50, Number(process.env.WSP_LECTURA_MAX_COLA) || 300);

  /** Clave de la sesión por defecto (número global histórico). */
  static readonly DEFAULT_KEY = '__default__';

  /** Sesiones activas, indexadas por clave lógica (conjunto normalizado). */
  private readonly sessions = new Map<string, WhatsappSession>();

  /**
   * Cache compartido para reintentos de mensajes (Signal retry protocol).
   * Un único cache por proceso evita colisiones de pre-keys entre sesiones.
   * stdTTL = 60 s (los reintentos de Signal expiran rápido).
   */
  private readonly msgRetryCounterCache = new NodeCache({ stdTTL: 60 });

  /**
   * Mensajes enviados (para reenvíos sin burbujas vacías) y su estado de
   * entrega. Ver `SentMessageStore`.
   */
  private readonly store: SentMessageStore;
  /** Revisión periódica de entregas (reintentos / sin entregar). */
  private revisionTimer: NodeJS.Timeout | null = null;
  private static readonly REVISION_MS = 10 * 60_000;

  /**
   * Una sola instancia por número: candado en RTDB con renovación periódica.
   * Ver `SessionLock` (evita dos conexiones al mismo WhatsApp en los deploys).
   */
  private readonly lock: SessionLock;
  private lockTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private static readonly LOCK_RETRY_MS = 5_000;

  constructor(private readonly firebase: FirebaseService) {
    this.store = new SentMessageStore(firebase, this.logger);
    this.lock = new SessionLock(firebase as any, this.logger);
  }

  // ---------------------------------------------------------------------------
  // Límites de envío por número (ver envio-limites.rules)
  // ---------------------------------------------------------------------------

  /** Conteo del día por número: clave `${dia}|${sesion}`. Se respalda en RTDB. */
  private readonly conteos = new Map<string, ContadorDia>();
  /** Desde cuándo calienta cada número (ms), tras una caída por cierre de sesión. */
  private readonly calentarDesde = new Map<string, number>();
  private limitesCargados = false;
  private static readonly LIMITES_ROOT = 'wsp_limites';

  private safeRtdbKey(k: string): string {
    return String(k || '').replace(/[.#$/\[\]]/g, '_') || '_';
  }

  /** Lee de RTDB las fechas de calentamiento (una vez por proceso). */
  private async cargarCalentamiento(): Promise<void> {
    if (this.limitesCargados) return;
    this.limitesCargados = true;
    // A mano por entorno: WSP_CALENTAR_DESDE_GOPASE=2026-12-04 (número global).
    const manual = Date.parse(String(process.env.WSP_CALENTAR_DESDE_GOPASE || ''));
    if (Number.isFinite(manual)) this.calentarDesde.set(WhatsappService.DEFAULT_KEY, manual);
    if (!this.firebase?.isEnabled?.()) return;
    try {
      const v = (await this.firebase.db().ref(`${WhatsappService.LIMITES_ROOT}/calentar`).get()).val() || {};
      for (const [k, t] of Object.entries(v)) {
        const n = Number(t);
        const prev = this.calentarDesde.get(k) || 0;
        if (Number.isFinite(n) && n > prev) this.calentarDesde.set(k, n);
      }
    } catch (e: any) {
      this.logger.warn(`No se pudo leer el calentamiento de WhatsApp: ${e?.message}`);
    }
  }

  /** Marca que un número debe volver a calentar (p. ej. WhatsApp cerró su sesión). */
  private marcarCalentamiento(clave: string): void {
    const t = Date.now();
    this.calentarDesde.set(clave, t);
    if (!this.firebase?.isEnabled?.()) return;
    this.firebase.db().ref(`${WhatsappService.LIMITES_ROOT}/calentar/${this.safeRtdbKey(clave)}`).set(t)
      .catch((e: any) => this.logger.warn(`No se pudo guardar el calentamiento: ${e?.message}`));
  }

  private async conteoDe(clave: string, dia: string): Promise<ContadorDia> {
    const k = `${dia}|${clave}`;
    const c = this.conteos.get(k);
    if (c) return c;
    let leido: ContadorDia = { total: 0, masivo: 0 };
    if (this.firebase?.isEnabled?.()) {
      try {
        const v = (await this.firebase.db().ref(`${WhatsappService.LIMITES_ROOT}/conteo/${dia}/${this.safeRtdbKey(clave)}`).get()).val();
        if (v) leido = { total: Number(v.total) || 0, masivo: Number(v.masivo) || 0 };
      } catch {
        /* sin RTDB: cuenta solo en memoria */
      }
    }
    // Otro envío pudo crearlo mientras se leía: no pisarlo.
    const ya = this.conteos.get(k);
    if (ya) return ya;
    // Limpia días viejos de la memoria.
    for (const key of this.conteos.keys()) if (!key.startsWith(`${dia}|`)) this.conteos.delete(key);
    this.conteos.set(k, leido);
    return leido;
  }

  private limitesDe(clave: string) {
    const env = process.env;
    return limitesDeSesion(clave, {
      base: {
        gopase: {
          topeDia: numeroEnv(env.WSP_TOPE_DIA_GOPASE, LIMITES_BASE.gopase.topeDia),
          topeMasivoDia: numeroEnv(env.WSP_TOPE_MASIVO_GOPASE, LIMITES_BASE.gopase.topeMasivoDia),
        },
        conjunto: {
          topeDia: numeroEnv(env.WSP_TOPE_DIA_CONJUNTO, LIMITES_BASE.conjunto.topeDia),
          topeMasivoDia: numeroEnv(env.WSP_TOPE_MASIVO_CONJUNTO, LIMITES_BASE.conjunto.topeMasivoDia),
        },
      },
      calentarDesde: this.calentarDesde.get(clave) ?? null,
    });
  }

  /**
   * Reserva un cupo de envío para este número hoy. Devuelve el motivo si ya no
   * hay cupo. La reserva se hace ANTES de enviar (dos envíos en paralelo no
   * pasan el tope); si el envío falla, se devuelve con `liberarCupo`.
   */
  private async reservarCupo(clave: string, canal: CanalWsp): Promise<{ ok: true; dia: string } | { ok: false; motivo: string }> {
    await this.cargarCalentamiento();
    const dia = diaColombia();
    const c = await this.conteoDe(clave, dia);
    const masivo = esMasivo(canal);
    const r = puedeEnviarHoy(c, this.limitesDe(clave), masivo);
    if (!r.ok) return r;
    c.total++;
    if (masivo) c.masivo++;
    this.guardarConteo(clave, dia, c);
    return { ok: true, dia };
  }

  private liberarCupo(clave: string, dia: string, canal: CanalWsp): void {
    const c = this.conteos.get(`${dia}|${clave}`);
    if (!c) return;
    c.total = Math.max(0, c.total - 1);
    if (esMasivo(canal)) c.masivo = Math.max(0, c.masivo - 1);
    this.guardarConteo(clave, dia, c);
  }

  private guardarConteo(clave: string, dia: string, c: ContadorDia): void {
    if (!this.firebase?.isEnabled?.()) return;
    this.firebase.db().ref(`${WhatsappService.LIMITES_ROOT}/conteo/${dia}/${this.safeRtdbKey(clave)}`)
      .set({ total: c.total, masivo: c.masivo, at: Date.now() })
      .catch(() => undefined);
  }

  /** Cupo de hoy de un número (para mostrarlo en la app o antes de un envío masivo). */
  async cupoHoy(conjunto?: string | null, canal: CanalWsp = 'conjunto'): Promise<{ clave: string; topeDia: number; topeMasivoDia: number; usados: number; masivos: number; disponibles: number }> {
    await this.cargarCalentamiento();
    const s = this.resolveSenderSession(conjunto, canal);
    const clave = s?.key || sesionesCandidatas(this.normalizeKey(conjunto), canal)[0] || WhatsappService.DEFAULT_KEY;
    const c = await this.conteoDe(clave, diaColombia());
    const l = this.limitesDe(clave);
    const restante = esMasivo(canal) ? Math.min(l.topeDia - c.total, l.topeMasivoDia - c.masivo) : l.topeDia - c.total;
    return { clave, topeDia: l.topeDia, topeMasivoDia: l.topeMasivoDia, usados: c.total, masivos: c.masivo, disponibles: Math.max(0, restante) };
  }

  async onModuleInit() {
    // Apagado propio ante SIGTERM/SIGINT (deploys de Render): no depende de que
    // el resto de la app termine su cierre. Antes el cierre de Nest nunca
    // llegaba a este servicio: la instancia vieja seguía conectada ~3 min, la
    // mataban sin guardar las llaves de cifrado y la nueva esperaba el candado.
    const alApagar = (senal: string) => {
      this.logger.warn(`Señal ${senal}: se cierran las sesiones de WhatsApp.`);
      void this.apagarSesiones();
    };
    process.once('SIGTERM', () => alApagar('SIGTERM'));
    process.once('SIGINT', () => alApagar('SIGINT'));
    this.cargarUltimoPrivado().catch(() => undefined);

    // Arranca la sesión por defecto (retrocompatibilidad con el número global).
    // Las sesiones por conjunto se crean on-demand cuando el admin pide su QR
    // o cuando se intenta notificar a ese conjunto.
    this.ensureSession(WhatsappService.DEFAULT_KEY)
      .connect()
      .catch((e) =>
        this.logger.error(`Fallo al iniciar la sesión por defecto: ${e?.message}`),
      );

    // Reconecta las sesiones de conjuntos que ya estaban vinculadas. Antes solo
    // volvían cuando el admin pedía su QR; mientras tanto sus mensajes salían
    // en silencio desde el número global de goPase.
    setTimeout(() => {
      this.restoreConjuntoSessions().catch((e) =>
        this.logger.error(`Fallo restaurando sesiones de conjuntos: ${e?.message}`),
      );
    }, 5000);

    // Entregas: recarga las pendientes de hoy/ayer (tras un reinicio), borra
    // los días vencidos y revisa cada 10 min qué reenviar. Todo en segundo
    // plano, fuera del arranque de la API.
    const arranque = setTimeout(() => {
      this.store
        .cargarRecientes()
        .then((n) => n && this.logger.log(`Entregas de WhatsApp recargadas: ${n}.`))
        .catch(() => undefined);
      this.store.limpiarViejos().catch(() => undefined);
    }, 20_000);
    arranque.unref?.();
    this.revisionTimer = setInterval(() => {
      this.revisarEntregas().catch((e) =>
        this.logger.warn(`Revisión de entregas falló: ${e?.message}`),
      );
    }, WhatsappService.REVISION_MS);
    this.revisionTimer.unref?.();

    // Renueva los candados de las sesiones de esta instancia. Si alguno se
    // perdió (otra instancia lo tomó), se cierra ese socket: así nunca hay dos
    // conexiones al mismo número.
    this.lockTimer = setInterval(() => {
      this.renovarCandados().catch(() => undefined);
    }, Math.round(this.lock.ttlMs / 3));
    this.lockTimer.unref?.();
    this.logger.log(`Instancia de WhatsApp: ${this.lock.owner}`);
  }

  private async renovarCandados(): Promise<void> {
    if (this.shuttingDown) return;
    for (const session of this.sessions.values()) {
      if (!session.lockHeld) continue;
      const ok = await this.lock.renew(session.sessionKey);
      if (ok || this.shuttingDown) continue;
      this.logger.error(
        `[${session.key}] Otra instancia tomó el candado de esta sesión: se cierra la conexión local.`,
      );
      session.lockHeld = false;
      session.ready = false;
      // El cierre dispara la reconexión, que espera el candado antes de conectar.
      try {
        session.sock?.end(undefined);
      } catch {
        // no-op
      }
    }
  }

  /**
   * Arranca, escalonadas, las sesiones de los conjuntos que tienen credenciales
   * guardadas en RTDB. Si alguna resulta no estar vinculada (pide QR), se apaga
   * sola (ver `autoRestore` en el handler de conexión).
   */
  private async restoreConjuntoSessions(): Promise<void> {
    if (!this.firebase.isEnabled()) return;
    const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos');
    let restauradas = 0;
    for (const c of conjuntos) {
      const key = this.normalizeKey(c?.nombre);
      if (key === WhatsappService.DEFAULT_KEY || this.sessions.has(key)) continue;
      const node = safeNodeKey(this.rowKeyFor(key));
      try {
        // Solo el campo chico `updatedAt`: no descarga el payload de la sesión.
        const snap = await this.firebase.db().ref(`${WSP_SESSION_ROOT}/${node}/updatedAt`).get();
        if (!snap.exists()) continue;
      } catch {
        continue;
      }
      const { session, connect } = this.ensureSession(key);
      session.autoRestore = true;
      connect().catch((e) =>
        this.logger.error(`[${key}] Error restaurando sesión: ${e?.message}`),
      );
      restauradas++;
      // Escalonar: varios handshakes simultáneos pesan en CPU/RAM de Render.
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (restauradas) this.logger.log(`Restauración: ${restauradas} sesiones de conjunto en curso.`);
  }

  /** Apaga una sesión sin borrar sus credenciales y la quita del mapa. */
  private stopSession(session: WhatsappSession): void {
    session.stopped = true;
    session.ready = false;
    session.currentQr = null;
    const sock = session.sock;
    session.sock = null;
    session.connecting = false;
    try {
      sock?.end(undefined);
    } catch {
      // no-op
    }
    if (session.lockTimer) clearTimeout(session.lockTimer);
    session.lockTimer = null;
    session.waitingLock = false;
    if (session.lockHeld) {
      session.lockHeld = false;
      this.lock.release(session.sessionKey).catch(() => undefined);
    }
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
  }

  /**
   * Apagado limpio (SIGTERM de Render en cada deploy; requiere
   * `app.enableShutdownHooks()` en main.ts). Orden: guardar las llaves de
   * cifrado pendientes, cerrar el socket SIN reconectar y liberar el candado,
   * para que la instancia nueva cargue llaves al día y conecte enseguida.
   */
  async onModuleDestroy() {
    await this.apagarSesiones();
  }

  private apagado: Promise<void> | null = null;
  /** Tope del apagado: Render mata el proceso a los ~30 s del SIGTERM. */
  static readonly APAGADO_MAX_MS = 10_000;

  /**
   * Cierra todas las sesiones en orden seguro, una sola vez:
   *   1. deja de procesar mensajes entrantes (ya no cambian las llaves),
   *   2. cierra el socket sin reconectar,
   *   3. guarda las llaves de cifrado pendientes,
   *   4. libera el candado para que la instancia nueva conecte en segundos.
   * Con tope de APAGADO_MAX_MS para no quedar colgado.
   */
  apagarSesiones(): Promise<void> {
    if (this.apagado) return this.apagado;
    this.shuttingDown = true;
    if (this.revisionTimer) clearInterval(this.revisionTimer);
    if (this.lockTimer) clearInterval(this.lockTimer);
    const inicio = Date.now();
    // Registro SÍNCRONO (fs.writeSync): al apagarse, stdout por pipe es
    // asíncrono y las últimas líneas se perdían; así se ve hasta dónde llegó.
    const paso = (texto: string) => {
      try {
        require('fs').writeSync(2, `[WhatsappService] Apagado +${Date.now() - inicio} ms: ${texto}\n`);
      } catch {
        /* no-op */
      }
    };
    paso(`inicio (${this.sessions.size} sesiones)`);
    process.once('exit', (code) => paso(`el proceso terminó (código ${code})`));
    // El registro mostró «el proceso terminó (código 0)» 3 ms después de la
    // señal: algo llama a process.exit antes de que se guarden las llaves. Se
    // pospone esa salida hasta terminar (o el tope) y se anota quién la pidió.
    const salirOriginal = process.exit.bind(process);
    (process as any).exit = (code?: number) => {
      const quien = String(new Error().stack || '').split('\n').slice(2, 6).map((l) => l.trim()).join(' | ');
      paso(`process.exit(${code ?? ''}) pedido; se espera a terminar. Origen: ${quien}`);
      void (this.apagado || Promise.resolve()).finally(() => salirOriginal(code));
      return undefined as never;
    };
    const cerrar = async (session: WhatsappSession) => {
      if (session.lockTimer) clearTimeout(session.lockTimer);
      session.ready = false;
      const sock: any = session.sock;
      try {
        // Ningún mensaje, recibo ni notificación más: así las llaves ya no
        // cambian mientras se guardan.
        const ws = sock?.ws;
        for (const ev of (ws?.eventNames?.() || []) as Array<string | symbol>) {
          if (typeof ev === 'string' && ev.startsWith('CB:')) ws.removeAllListeners(ev);
        }
        sock?.ev?.removeAllListeners('connection.update');
      } catch {
        /* no-op */
      }
      paso(`[${session.key}] entrantes detenidos`);
      try {
        await Promise.race([Promise.resolve(sock?.end(undefined)), new Promise((r) => setTimeout(r, 3_000))]);
      } catch {
        /* no-op */
      }
      paso(`[${session.key}] socket cerrado`);
      // Cada paso con su propio tope: si guardar se demora, igual se libera el
      // candado para que la instancia nueva no espere a que venza (45 s).
      const conTope = <T>(p: Promise<T>, ms: number) =>
        Promise.race([p.then(() => 'ok' as const), new Promise<'tope'>((r) => setTimeout(() => r('tope'), ms))]);
      try {
        const r = await conTope(Promise.resolve(session.flushSession?.()), 4_000);
        paso(`[${session.key}] ${r === 'ok' ? 'llaves guardadas' : 'guardar llaves tardó más de 4 s (se sigue)'}`);
      } catch (e: any) {
        paso(`[${session.key}] ERROR guardando llaves: ${e?.message}`);
      }
      if (session.lockHeld) {
        session.lockHeld = false;
        try {
          const r = await conTope(this.lock.release(session.sessionKey), 3_000);
          paso(`[${session.key}] ${r === 'ok' ? 'candado liberado' : 'liberar el candado tardó más de 3 s'}`);
        } catch (e: any) {
          paso(`[${session.key}] ERROR liberando candado: ${e?.message}`);
        }
      } else {
        paso(`[${session.key}] no tenía el candado`);
      }
    };
    const trabajo = (async () => {
      await Promise.all([...this.sessions.values()].map((x) => cerrar(x)));
      await this.store.flush().catch(() => undefined);
    })();
    // Este temporizador NO se libera (sin unref): mantiene vivo el proceso
    // hasta terminar. Antes, con todo cerrado, Node salía a mitad del guardado
    // (registro: se detenía en «socket cerrado») y el candado no se liberaba.
    const tope = new Promise<'tope'>((r) => setTimeout(() => r('tope'), WhatsappService.APAGADO_MAX_MS));
    this.apagado = Promise.race([trabajo.then(() => 'ok' as const), tope]).then((r) => {
      const ms = Date.now() - inicio;
      if (r === 'tope') paso(`superó ${WhatsappService.APAGADO_MAX_MS / 1000} s; puede quedar algo sin guardar`);
      else paso(`listo: sesiones guardadas y candados liberados (${ms} ms)`);
    });
    return this.apagado;
  }

  // ---------------------------------------------------------------------------
  // Gestión de claves y sesiones
  // ---------------------------------------------------------------------------

  /** Normaliza el nombre de conjunto a una clave estable para indexar sesiones. */
  private normalizeKey(conjunto?: string | null): string {
    const c = (conjunto == null ? '' : String(conjunto)).trim().toLowerCase();
    return c || WhatsappService.DEFAULT_KEY;
  }

  /** Clave de persistencia (nodo RTDB) para una sesión. */
  private rowKeyFor(key: string): string {
    return key === WhatsappService.DEFAULT_KEY ? 'session' : `session:${key}`;
  }

  /**
   * Devuelve la sesión para la clave dada, creando su registro en memoria si no
   * existe. No conecta por sí misma: usa `.connect()` o `ensureConnected()`.
   */
  private ensureSession(key: string): {
    session: WhatsappSession;
    connect: () => Promise<void>;
  } {
    let session = this.sessions.get(key);
    if (!session) {
      session = {
        key,
        sessionKey: this.rowKeyFor(key),
        sock: null,
        ready: false,
        currentQr: null,
        clearSession: null,
        flushSession: null,
        connecting: false,
        consecutiveFailures: 0,
        usePairing: false,
        pairingPhone: null,
        pairingCode: null,
        stopped: false,
        autoRestore: false,
        lockHeld: false,
        waitingLock: false,
        lockTimer: null,
      };
      this.sessions.set(key, session);
    }
    return { session, connect: () => this.connect(session!) };
  }

  /** Arranca la conexión de una sesión si aún no está lista ni conectando. */
  private ensureConnected(key: string): WhatsappSession {
    const { session, connect } = this.ensureSession(key);
    // Pedido explícito (QR del admin): la sesión vuelve a estar habilitada.
    session.stopped = false;
    session.autoRestore = false;
    if (!session.ready && !session.connecting && !session.sock) {
      connect().catch((e) =>
        this.logger.error(`Error conectando sesión '${key}': ${e?.message}`),
      );
    }
    return session;
  }

  // ---------------------------------------------------------------------------
  // Estado / QR (por conjunto)
  // ---------------------------------------------------------------------------

  /** True si la sesión del conjunto (o la por defecto) está conectada. */
  isReady(conjunto?: string | null): boolean {
    const key = this.normalizeKey(conjunto);
    return this.sessions.get(key)?.ready ?? false;
  }

  /**
   * Devuelve el QR actual (crudo + PNG dataURL) de la sesión del conjunto.
   * Si la sesión no existe aún, la crea y arranca la conexión para generar QR.
   */
  async getQr(
    conjunto?: string | null,
  ): Promise<{ qr: string; pngDataUrl: string } | null> {
    const key = this.normalizeKey(conjunto);
    const session = this.ensureConnected(key);
    if (session.ready) return null;
    if (!session.currentQr) return null;
    const pngDataUrl = await QRCode.toDataURL(session.currentQr);
    return { qr: session.currentQr, pngDataUrl };
  }

  /**
   * Vinculación por CÓDIGO (pairing code) para el conjunto. Devuelve un código
   * de 8 caracteres que el admin ingresa en su WhatsApp:
   *   WhatsApp > Dispositivos vinculados > Vincular con número de teléfono.
   *
   * Pensado para cuando el admin abre la app EN EL MISMO teléfono donde tiene
   * WhatsApp (no puede escanear su propio QR). Requiere el número en formato
   * internacional (se normaliza a solo dígitos). Si ya está conectado, devuelve
   * `ready: true` sin generar código.
   */
  async getPairingCode(
    conjunto: string | null | undefined,
    phone: string,
  ): Promise<{ ready: boolean; code: string | null; message?: string }> {
    const key = this.normalizeKey(conjunto);
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits || digits.length < 10) {
      return { ready: false, code: null, message: 'Número de teléfono inválido.' };
    }
    this.logger.log(`[${key}] Pairing code solicitado para número: ${digits} (${digits.length} dígitos)`);

    const { session } = this.ensureSession(key);
    session.stopped = false;
    session.autoRestore = false;
    if (session.ready) {
      return { ready: true, code: null, message: 'WhatsApp ya está conectado.' };
    }

    // Si ya hay un código vigente para el MISMO número, reutilízalo (evita
    // reiniciar el socket en cada poll del frontend).
    if (session.usePairing && session.pairingPhone === digits && session.pairingCode) {
      return { ready: false, code: session.pairingCode };
    }

    // Activa el modo pairing y reinicia el socket para que solicite el código
    // en el próximo connect(). Limpiamos cualquier QR/estado previo.
    session.usePairing = true;
    session.pairingPhone = digits;
    session.pairingCode = null;
    session.currentQr = null;

    // Fuerza una reconexión limpia (el handler connect() pedirá el código).
    // IMPORTANTE: si hay credenciales residuales de una sesión anterior con QR
    // (creds.me está seteado pero creds.registered=false), WhatsApp rechaza el
    // pairing code porque ya reconoce el dispositivo como registrado a medias.
    // Limpiamos la sesión persistida para garantizar un estado limpio.
    try {
      session.sock?.ev.removeAllListeners('connection.update');
      await session.sock?.end(undefined);
    } catch {
      // no-op
    }
    session.sock = null;
    session.connecting = false;

    // Limpiar credenciales residuales antes de pedir el código: evita que
    // WhatsApp rechace el pairing por un creds.me de una sesión previa.
    if (session.clearSession) {
      await session.clearSession().catch(() => undefined);
    }

    this.connect(session).catch((e) =>
      this.logger.error(`[${key}] Error conectando para pairing: ${e?.message}`),
    );

    // Espera a que el código esté disponible (lo genera connect() tras ~5s + reintentos).
    const maxMs = 30000;
    const step = 1000;
    let waited = 0;
    while (waited < maxMs) {
      if (session.ready) return { ready: true, code: null };
      if (session.pairingCode) return { ready: false, code: session.pairingCode };
      await new Promise((r) => setTimeout(r, step));
      waited += step;
    }
    return {
      ready: false,
      code: null,
      message: 'No se pudo generar el código aún. Intenta de nuevo en unos segundos.',
    };
  }

  // ---------------------------------------------------------------------------
  // Conexión (por sesión)
  // ---------------------------------------------------------------------------

  private async connect(session: WhatsappSession): Promise<void> {
    // Evita conexiones concurrentes de la misma sesión: dos sockets con la
    // misma credencial rompen el descifrado ("unable to authenticate data").
    if (session.stopped) {
      this.logger.debug(`connect('${session.key}') ignorado: sesión apagada.`);
      return;
    }
    if (this.shuttingDown) return;
    if (session.connecting) {
      this.logger.debug(
        `connect('${session.key}') ignorado: ya hay una conexión en curso.`,
      );
      return;
    }
    session.connecting = true;
    if (session.lockTimer) {
      clearTimeout(session.lockTimer);
      session.lockTimer = null;
    }

    // Una sola instancia por número: si otra (p. ej. la vieja durante un
    // deploy) tiene el candado, se espera a que lo libere ANTES de cargar las
    // llaves, para leerlas ya guardadas y no pisarlas.
    if (!(await this.lock.acquire(session.sessionKey))) {
      session.connecting = false;
      session.lockHeld = false;
      if (!session.waitingLock) {
        this.logger.warn(
          `[${session.key}] Otra instancia usa este WhatsApp; se espera a que lo libere...`,
        );
      }
      session.waitingLock = true;
      if (!session.stopped && !this.shuttingDown) {
        session.lockTimer = setTimeout(() => {
          session.lockTimer = null;
          this.connect(session).catch((e) => this.logger.error(e));
        }, WhatsappService.LOCK_RETRY_MS);
        session.lockTimer.unref?.();
      }
      return;
    }
    if (session.waitingLock) this.logger.log(`[${session.key}] Candado obtenido: conectando.`);
    session.waitingLock = false;
    session.lockHeld = true;

    // Cerrar cualquier socket previo de esta sesión antes de crear uno nuevo.
    try {
      session.sock?.ev.removeAllListeners('connection.update');
      await session.sock?.end(undefined);
    } catch {
      // no-op
    }
    session.sock = null;

    let state: Awaited<ReturnType<typeof useFirebaseAuthState>>['state'];
    let saveCreds: () => Promise<void>;
    try {
      const auth = await useFirebaseAuthState(this.firebase, session.sessionKey);
      state = auth.state;
      saveCreds = auth.saveCreds;
      session.clearSession = auth.clear;
      session.flushSession = auth.flush;
      this.logger.log(`[${session.key}] Sesión cargada desde RTDB. ${memSummary()}`);
    } catch (e: any) {
      session.connecting = false;
      this.logger.error(
        `No se pudo cargar la sesión '${session.key}' desde Firebase: ${e?.message}. Reintentando en 10s...`,
      );
      setTimeout(
        () => this.connect(session).catch((err) => this.logger.error(err)),
        10000,
      );
      return;
    }

    const waVersion = await this.versionWhatsapp();
    session.sock = makeWASocket({
      // Versión vigente de WhatsApp Web (ver wa-version.ts): con la que trae el
      // paquete, WhatsApp cierra la conexión con code=405.
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      // ── Corrección "Esperando mensaje" en el dispositivo vinculado ──────────
      // getMessage: WhatsApp lo pide cuando un dispositivo (el destinatario o
      // el propio teléfono del emisor) no pudo descifrar un mensaje y solicita
      // reenviarlo. Se busca en memoria y, tras un reinicio, en RTDB.
      // Si no existe se devuelve undefined: Baileys no reenvía. NUNCA
      // `{ conversation: '' }`: eso se reenviaba y llegaba como burbuja VACÍA.
      getMessage: async (key) => (key.id ? this.store.get(session.key, key.id) : undefined),
      // Evita descargar el historial completo al reconectar (reduce pre-keys
      // duplicadas y colisiones de senderKeys que causan descifrado fallido).
      syncFullHistory: false,
      // Cache de reintentos de mensajes (compartido entre sesiones del proceso).
      // Previene que el contador de reintentos de Signal se pierda entre
      // reconexiones rápidas del mismo proceso.
      msgRetryCounterCache: this.msgRetryCounterCache,
      // No marcar el número como "en línea" al conectar (reduce firma detectable).
      markOnlineOnConnect: false,
      // Este servicio SOLO envía. Sin esto, Baileys descifra todo lo que llega
      // al número vinculado (grupos, estados, canales): cada mensaje cuesta CPU,
      // dispara "Bad MAC" cuando la sender-key no coincide, provoca reintentos y
      // reescrituras de la sesión en RTDB, y bloquea el event loop que también
      // atiende la API (la app "se queda pensando").
      // Los grupos se ignoran salvo el grupo de pagos configurado del conjunto.
      shouldIgnoreJid: (jid) =>
        !!((isJidGroup(jid) && !this.lectura.get(session.key)?.grupos.has(jid)) || isJidBroadcast(jid) || isJidNewsletter(jid)),
      // Nunca procesar historial (también genera descifrado y escrituras).
      // Baileys 7: los mapeos LID↔teléfono y las claves de la app llegan por
      // la sincronización inicial. Desactivarla toda deja la sesión sin esos
      // mapeos ("Esperando este mensaje" en el destinatario). Solo se evita la
      // descarga del historial COMPLETO (lo mismo que hace Baileys por defecto).
      shouldSyncHistoryMessage: (msg: any) => msg?.syncType !== Baileys.proto.HistorySync.HistorySyncType.FULL,
    });
    session.connecting = false;

    session.sock.ev.on('creds.update', saveCreds);
    this.ackIncomingWithoutDecrypt(session);

    // Guardar mensajes en Firebase (TTL 24h) para que getMessage() los encuentre
    // tras un reinicio de Render.
    session.sock.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        // Mensajes temporales: se responde con la misma duración del chat.
        if (!msg.key?.fromMe && msg.message && msg.key?.remoteJid) {
          const exp = expiracionDe(msg.message);
          this.temporales.anotar(session.key, String(msg.key.remoteJid), exp);
          const pn = pnDeClave(msg.key);
          if (pn) this.temporales.anotar(session.key, pn, exp);
        }
        // Número GLOBAL de GoPase: chats privados -> agente de atención.
        if (session.key === WhatsappService.DEFAULT_KEY && !msg.key?.fromMe && !this.esChatPrivado(msg.key?.remoteJid)) {
          this.logger.log(`[agente] Mensaje al número global que no es de chat privado: se ignora.`);
        }
        if (session.key === WhatsappService.DEFAULT_KEY && this.esChatPrivado(msg.key?.remoteJid)) {
          if (!msg.key?.fromMe && msg.message && this.manejadorAgente) {
            this.descifradoTarde(String(msg.key?.id || ''));
            this.entregarAgente(msg).catch((e) => this.logger.warn(`[agente] Mensaje no procesado: ${e?.message}`));
          } else if (!msg.key?.fromMe && !msg.message && this.manejadorAgente) {
            this.logger.warn(`[agente] Mensaje privado que no se pudo descifrar (stub ${msg.messageStubType ?? '?'}).`);
            this.anotarFalloDescifrado(String(msg.key?.id || ''));
          }
        }
        // Solo los mensajes PROPIOS: getMessage() los pide para reenviar la
        // copia al teléfono principal. Guardar los entrantes solo llenaba RAM.
        if (msg.key?.fromMe && msg.key?.id && msg.message) {
          this.store.remember(session.key, msg.key.id, msg.message);
        } else if (!msg.key?.fromMe && msg.message && this.manejadorEntrantes && this.lectura.has(session.key)) {
          this.entregarEntrante(session, msg).catch((e) =>
            this.logger.warn(`[${session.key}] Mensaje entrante no procesado: ${e?.message}`),
          );
        }
      }
    });

    // Recibos de entrega/lectura (y errores) de los mensajes que envió el
    // servicio. Los de mensajes escritos desde el teléfono se ignoran.
    session.sock.ev.on('messages.update', (updates) => {
      for (const u of updates) {
        const status = u.update?.status;
        if (!u.key?.fromMe || !u.key.id || status == null) continue;
        const error = Array.isArray(u.update?.messageStubParameters)
          ? String(u.update.messageStubParameters[0] ?? '')
          : undefined;
        const e = this.store.actualizarEstado(u.key.id, Number(status), error);
        if (e?.estado === 'error' && e.reintentos < this.store.maxReintentos) {
          // Error en el acuse del servidor: un reenvío con el MISMO id (el
          // destinatario nunca ve duplicados) a los 10 s.
          const t = setTimeout(() => {
            this.reenviar(e).catch(() => undefined);
          }, 10_000);
          t.unref?.();
        }
      }
    });

    // Vinculación por CÓDIGO (pairing code): si se solicitó y la sesión aún no
    // está registrada, pedimos el código a WhatsApp en vez de usar el QR. Debe
    // hacerse recién creado el socket y ANTES de que se registre.
    // - 5s de delay: da margen suficiente para el handshake TLS incluso en cold
    //   start de Render (3s era insuficiente con latencia de red alta).
    // - Reintentos (máx 3): si WhatsApp responde con error transitorio (p.ej.
    //   rate-limit o conexión en progreso) se reintenta cada 3s.
    if (session.usePairing && session.pairingPhone && !state.creds.registered) {
      const sockRef = session.sock;
      const phone = session.pairingPhone;
      const tryRequest = (attempt: number) => {
        // Evita pedir el código si entretanto la sesión conectó o se recicló.
        if (session.sock !== sockRef || session.ready) return;
        sockRef
          .requestPairingCode(phone)
          .then((code) => {
            session.pairingCode = code;
            this.logger.log(
              `[${session.key}] Código de emparejamiento generado para ${phone}: ${code}`,
            );
          })
          .catch((e: any) => {
            this.logger.warn(
              `[${session.key}] Intento ${attempt} de pairing code falló: ${e?.message}`,
            );
            if (attempt < 3 && !session.ready && session.sock === sockRef) {
              // Reintenta en 3s (máx 3 intentos).
              setTimeout(() => tryRequest(attempt + 1), 3000);
            } else {
              session.pairingCode = null;
              this.logger.error(
                `[${session.key}] No se pudo generar el código de emparejamiento tras ${attempt} intentos.`,
              );
            }
          });
      };
      setTimeout(() => tryRequest(1), 5000);
    }

    session.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && session.autoRestore) {
        // Restauración automática al arrancar, pero la sesión NO estaba
        // vinculada (pide QR): se apaga en vez de quedar emitiendo QR. Se
        // vuelve a encender cuando el admin pida su QR (getQr/pairing).
        this.logger.warn(
          `[${session.key}] No estaba vinculada (pidió QR); se apaga la restauración automática.`,
        );
        this.stopSession(session);
        return;
      }

      if (qr) {
        if (session.key === WhatsappService.DEFAULT_KEY && !session.currentQr) this.registrarEventoGlobal('esperando_qr');
        session.currentQr = qr;
        this.logger.warn(
          `[${session.key}] Escanea este QR con WhatsApp para vincular el número emisor:`,
        );
        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === 'open') {
        session.ready = true;
        // Ya probó estar vinculada: desde aquí se comporta como una sesión normal.
        session.autoRestore = false;
        session.currentQr = null;
        session.consecutiveFailures = 0;
        // Vinculación completada: ya no se necesita el código ni el modo pairing.
        session.pairingCode = null;
        session.usePairing = false;
        session.pairingPhone = null;
        this.logger.log(`[${session.key}] Conexión con WhatsApp establecida.`);
        if (session.key === WhatsappService.DEFAULT_KEY) {
          this.conectadoDesdeGlobal = Date.now();
          this.registrarEventoGlobal('conectado');
        }
      }

      if (connection === 'close') {
        session.ready = false;
        if (session.key === WhatsappService.DEFAULT_KEY) {
          const t = Date.now();
          this.caidasGlobal = [...this.caidasGlobal.filter((x) => t - x <= 3_600_000), t];
          this.conectadoDesdeGlobal = 0;
          if (!session.stopped && !this.shuttingDown && Date.now() > this.cierreGlobalEsperadoHasta) {
            const code = (lastDisconnect?.error as Boom)?.output?.statusCode;
            this.registrarEventoGlobal(tipoCierre(code), textoEvento(tipoCierre(code), code));
          }
        }
        // Sesión apagada a propósito (unlink / restauración no vinculada) o
        // proceso apagándose: no reconectar.
        if (session.stopped || this.shuttingDown) return;
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        session.consecutiveFailures++;

        // ÚNICO caso en que las credenciales ya no sirven: WhatsApp cerró el
        // dispositivo vinculado (logout real, statusCode 401). Solo aquí se
        // limpia la sesión para poder generar un QR nuevo. En cualquier otro
        // escenario (timeouts, cold start de Render al despertar, reinicios,
        // pérdidas de red, 5xx) las credenciales SIGUEN siendo válidas, así que
        // NO se borran: solo se reconecta. Borrarlas era lo que obligaba a
        // reescanear el QR y rompía la persistencia del vínculo.
        // 401 (logout) o 403 (prohibido): WhatsApp cerró o restringió el número,
        // típicamente por una suspensión. Al volver, arranca con topes bajos.
        if (loggedOut || statusCode === 403) this.marcarCalentamiento(session.key);
        if (loggedOut) {
          this.logger.error(
            `[${session.key}] WhatsApp cerró la sesión (logout). Limpiando credenciales para regenerar QR...`,
          );
          session.consecutiveFailures = 0;
          session.clearSession?.()
            .catch((e) =>
              this.logger.error(
                `[${session.key}] Error limpiando sesión: ${e?.message}`,
              ),
            )
            .finally(() => {
              // Reconecta para que getQr() pueda emitir un QR nuevo.
              setTimeout(
                () => this.connect(session).catch((e) => this.logger.error(e)),
                3000,
              );
            });
          return;
        }

        // Backoff exponencial acotado (5s, 10s, 20s, 40s... máx 60s). Reintenta
        // indefinidamente SIN borrar credenciales: la sesión se recupera sola
        // cuando la red/servicio vuelve, aunque Render haya dormido el proceso.
        const delay = Math.min(60000, 5000 * 2 ** (session.consecutiveFailures - 1));
        this.logger.warn(
          `[${session.key}] Conexión cerrada (intento ${session.consecutiveFailures}, code=${statusCode ?? 'n/a'}). ` +
            `Reintentando en ${Math.round(delay / 1000)}s SIN borrar la sesión...`,
        );
        setTimeout(
          () => this.connect(session).catch((e) => this.logger.error(e)),
          delay,
        );
      }
    });
  }

  /**
   * Este servicio SOLO envía: los mensajes que llegan al número vinculado no se
   * usan. Aun así Baileys descifraba cada uno, y con sesiones Signal
   * desincronizadas todos fallaban ("Bad MAC"): WhatsApp los reenviaba sin fin
   * y al reconectar entregaba el atraso completo (35k+ por minuto en logs de
   * producción). Ese descifrado congelaba el event loop ~2 min, la API dejaba
   * de responder y WhatsApp cortaba por timeout (408), repitiendo el ciclo.
   *
   * Aquí se intercepta el evento de mensaje ANTES de Baileys: los de terceros
   * solo se confirman (ack, sin descifrar) para que WhatsApp los dé por
   * entregados y no los reenvíe. Los del propio número (el teléfono comparte
   * por ahí claves con el dispositivo vinculado) siguen el flujo normal. Los
   * recibos (`CB:receipt`), incluidos los reintentos de lo que ENVIAMOS, no se
   * tocan.
   */
  private ackIncomingWithoutDecrypt(session: WhatsappSession): void {
    const sock: any = session.sock;
    const ws = sock?.ws;
    if (!ws?.listeners || typeof sock.sendMessageAck !== 'function') {
      this.logger.warn(`[${session.key}] No se pudo instalar el filtro de mensajes entrantes.`);
      return;
    }
    const original: ((node: any) => void)[] = ws.listeners('CB:message');
    ws.removeAllListeners('CB:message');
    this.logger.log(
      `[${session.key}] Filtro de mensajes entrantes activo (se confirman sin descifrar; ${original.length} handler reemplazado).`,
    );
    let acked = 0;
    let timer: NodeJS.Timeout | null = null;
    ws.on('CB:message', (node: any) => {
      // Excepción opt-in: grupo de pagos / chats directos de conjuntos que
      // activaron "Pagos por WhatsApp" (con cortacircuitos por minuto).
      const decision = this.decisionLectura(session, node);
      if (decision === 'leer') {
        this.pasarAHandlers(session, original, node);
        return;
      }
      if (decision === 'encolar') {
        this.encolarLectura(session, original, node);
        return;
      }
      // Ningún mensaje entrante se descifra, ni siquiera los de control del
      // propio teléfono (category="peer"): con su sesión Signal dañada, cada
      // uno probaba ~40 sesiones viejas (miles de "Bad MAC") y congelaba el
      // event loop ~16 s. Solo sirven para sincronizar chats/contactos, que
      // este servicio no usa. Los envíos y sus recibos no dependen de ellos.
      acked++;
      if (!timer) {
        timer = setTimeout(() => {
          this.logger.log(`[${session.key}] ${acked} mensajes entrantes confirmados sin descifrar.`);
          acked = 0;
          timer = null;
        }, 15_000);
        timer.unref();
      }
      sock.sendMessageAck(node).catch(() => undefined);
    });
  }

  // ------------------------------------------------------------------
  // Lectura de mensajes (Pagos por WhatsApp)
  // ------------------------------------------------------------------

  /** Registra quién atiende los mensajes entrantes permitidos. */
  alRecibirMensaje(fn: (m: MensajeEntrante) => Promise<void>): void {
    this.manejadorEntrantes = fn;
  }

  // ------------------------------------------------------------------
  // Agente de GoPase (número global)
  // ------------------------------------------------------------------

  /** Registra quién atiende los mensajes privados al número global. */
  alRecibirAgente(fn: (m: MensajeAgente) => Promise<void>): void {
    this.manejadorAgente = fn;
  }

  /**
   * Salud del número global para las alertas del agente: si está conectado,
   * cuándo llegó el último chat privado y cuándo se cayó la conexión (última hora).
   */
  saludGlobal(): { conectado: boolean; ultimoPrivado: number; caidas: number[]; fallosDescifrado: number[] } {
    const s = this.sessions.get(WhatsappService.DEFAULT_KEY);
    const t = Date.now();
    return {
      conectado: !!(s && s.ready && s.sock),
      ultimoPrivado: this.ultimoPrivadoGlobal,
      caidas: this.caidasGlobal.filter((x) => t - x <= 3_600_000),
      fallosDescifrado: this.fallosDescifradoGlobal.filter((x) => t - x <= 3_600_000),
    };
  }

  /** Número (solo dígitos) del WhatsApp global vinculado, o '' si no está conectado. */
  numeroGlobal(): string {
    const s = this.sessions.get(WhatsappService.DEFAULT_KEY);
    const id = String((s?.sock as any)?.user?.id || '');
    return id.split('@')[0].split(':')[0].replace(/\D/g, '');
  }

  /**
   * Detalle del número global para su pantalla en la consola: desde cuándo está
   * conectado, versión de WhatsApp Web en uso, tope de envíos del día y si
   * está esperando que se escanee el QR.
   */
  detalleGlobal(): { conectadoDesde: number | null; version: string | null; topeDia: number; esperandoQr: boolean } {
    const s = this.sessions.get(WhatsappService.DEFAULT_KEY);
    const conectado = !!(s && s.ready && s.sock);
    return {
      conectadoDesde: conectado && this.conectadoDesdeGlobal > 0 ? this.conectadoDesdeGlobal : null,
      version: this.waVersionCache ? this.waVersionCache.version.join('.') : null,
      topeDia: this.limitesDe(WhatsappService.DEFAULT_KEY).topeDia,
      esperandoQr: !!(s && !s.ready && (s.currentQr || s.pairingCode)),
    };
  }

  /** Fallos de descifrado en espera: Baileys pide reenviar y puede llegar bien después. */
  private readonly fallosEnEspera = new Map<string, NodeJS.Timeout>();
  static readonly ESPERA_REINTENTO_MS = 60_000;

  /** Un chat al global no se pudo leer: cuenta como fallo si el reintento no llega en 60 s. */
  private anotarFalloDescifrado(id: string): void {
    if (id && this.fallosEnEspera.has(id)) return;
    const t = setTimeout(() => {
      if (id) this.fallosEnEspera.delete(id);
      const ahora = Date.now();
      this.fallosDescifradoGlobal = [...this.fallosDescifradoGlobal.filter((x) => ahora - x <= 6 * 3_600_000), ahora];
      this.registrarEventoGlobal('no_descifra');
    }, WhatsappService.ESPERA_REINTENTO_MS);
    t.unref?.();
    if (id) this.fallosEnEspera.set(id, t);
  }

  /** El reintento llegó y se pudo leer: no era un fallo. */
  private descifradoTarde(id: string): void {
    const t = id ? this.fallosEnEspera.get(id) : undefined;
    if (!t) return;
    clearTimeout(t);
    this.fallosEnEspera.delete(id);
    this.logger.log('[agente] Un mensaje que no se pudo leer llegó bien en el reintento.');
  }

  private ultimoPrivadoGuardado = 0;
  /** Guarda (máx. 1 vez por minuto) cuándo llegó el último chat privado. */
  private guardarUltimoPrivado(): void {
    if (!this.firebase.isEnabled() || this.ultimoPrivadoGlobal - this.ultimoPrivadoGuardado < 60_000) return;
    this.ultimoPrivadoGuardado = this.ultimoPrivadoGlobal;
    this.firebase.db().ref(ULTIMO_PRIVADO_RTDB).set(this.ultimoPrivadoGlobal).catch(() => undefined);
  }

  /**
   * Al arrancar, retoma cuándo llegó el último chat privado. Sin esto cada
   * deploy reiniciaba el reloj de "sin mensajes" y la alerta nunca saltaba.
   */
  private async cargarUltimoPrivado(): Promise<void> {
    if (!this.firebase.isEnabled()) return;
    const alArrancar = this.ultimoPrivadoGlobal;
    const v = Number(await this.firebase.db().ref(ULTIMO_PRIVADO_RTDB).get().then((x) => x.val()).catch(() => null));
    // Si mientras tanto llegó un chat, manda ese (es más nuevo).
    if (this.ultimoPrivadoGlobal === alArrancar && Number.isFinite(v) && v > 0 && v < alArrancar) {
      this.ultimoPrivadoGlobal = v;
      this.ultimoPrivadoGuardado = v;
    }
  }

  /** Registro de conexión del número global (más reciente primero). */
  async eventosDelGlobal(): Promise<EventoGlobal[]> {
    await this.cargarEventosGlobal();
    return this.eventosGlobal.slice();
  }

  /** Completa el registro con lo guardado en RTDB. Devuelve false si no se pudo leer. */
  private async cargarEventosGlobal(): Promise<boolean> {
    if (this.eventosGlobalCargados) return true;
    if (!this.firebase.isEnabled()) return false;
    try {
      const raw = (await this.firebase.db().ref(EVENTOS_GLOBAL_RTDB).get()).val();
      // Lo de este proceso (más nuevo) va primero; se completa con lo guardado.
      const guardados = normalizarEventos(raw).filter((e) => !this.eventosGlobal.some((x) => x.ts === e.ts && x.tipo === e.tipo));
      this.eventosGlobal = [...this.eventosGlobal, ...guardados].sort((a, b) => b.ts - a.ts).slice(0, 50);
      this.eventosGlobalCargados = true;
      return true;
    } catch {
      /* se reintenta en la próxima lectura */
      return false;
    }
  }

  /** Anota un evento del número global y lo guarda en RTDB (agrupado, sin bloquear). */
  private registrarEventoGlobal(tipo: TipoEventoGlobal, detalle?: string): void {
    this.eventosGlobal = agregarEvento(this.eventosGlobal, { ts: Date.now(), tipo, detalle: detalle || textoEvento(tipo) });
    if (!this.firebase.isEnabled() || this.eventosGlobalTimer) return;
    this.eventosGlobalTimer = setTimeout(() => {
      this.eventosGlobalTimer = null;
      // Sin leer antes lo guardado, no se escribe: así no se borra el historial.
      this.cargarEventosGlobal()
        .then((ok) => (ok ? this.firebase.db().ref(EVENTOS_GLOBAL_RTDB).set(this.eventosGlobal) : undefined))
        .catch((e) => this.logger.warn(`No se pudo guardar el registro del número global: ${e?.message}`));
    }, 2_000);
    this.eventosGlobalTimer.unref?.();
  }

  /**
   * Resumen (solo lectura) de las sesiones de conjuntos en ESTE servidor, para la
   * consola del superadmin. No incluye la global (ver `saludGlobal`). Sin teléfonos.
   */
  resumenSesiones(): Array<{ key: string; conectado: boolean; esperandoQr: boolean; lecturaPagos: { grupos: number; chats: boolean } | null }> {
    const keys = new Set<string>([...this.sessions.keys(), ...this.lectura.keys()]);
    keys.delete(WhatsappService.DEFAULT_KEY);
    return [...keys].sort().map((key) => {
      const s = this.sessions.get(key);
      const l = this.lectura.get(key);
      return {
        key,
        conectado: !!(s && s.ready && s.sock),
        esperandoQr: !!(s && !s.ready && (s.currentQr || s.pairingCode)),
        lecturaPagos: l ? { grupos: l.grupos.size, chats: l.chats } : null,
      };
    });
  }

  /**
   * Responde en un chat privado desde el número global de GoPase.
   * Si el chat llegó como `@lid` y se conoce el teléfono, se responde al chat del
   * número (`@s.whatsapp.net`): enviar al LID sin sesión Signal hacia él no da
   * error, pero el mensaje nunca llega (el agente "respondía" y nadie lo veía).
   */
  /**
   * Responde por el número global. `autor` queda en la bandeja de la consola:
   * por defecto 'a' (agente) si va con ritmo humano y 's' (automático) si no.
   */
  async responderGlobal(
    jid: string,
    texto: string,
    telefono?: string,
    opts: { humano?: boolean; autor?: AutorBandeja; por?: string } = {},
  ): Promise<boolean> {
    const autor: AutorBandeja = opts.autor ?? (opts.humano ? 'a' : 's');
    const anotar = (t: string) =>
      this.registrarBandeja(jid, telefono || '', '', { r: autor, t, ts: Date.now(), ...(autor === 'h' && opts.por ? { por: opts.por } : {}) });
    const destino = this.destinoGlobal(jid, telefono);
    if (!opts.humano) {
      const ok = await this.responder('', destino, texto);
      if (ok) anotar(texto);
      return ok;
    }

    // Como una persona: "escribiendo…" el tiempo que tomaría escribirlo (ya
    // cuenta lo que tardó la IA) y las respuestas largas en varias burbujas.
    const partes = dividirRespuesta(texto);
    if (!partes.length) return false;
    const inicio = this.escribiendo.get(destino)?.desde ?? Date.now();
    this.presencia(destino, 'composing');
    let enviados = 0;
    for (let i = 0; i < partes.length; i++) {
      const falta = tiempoEscritura(partes[i], Math.random()) - (i === 0 ? Date.now() - inicio : 0);
      if (falta > 0) await new Promise((r) => setTimeout(r, falta));
      const ok = await this.responder('', destino, partes[i]);
      if (!ok) break;
      enviados++;
      if (i < partes.length - 1) {
        await new Promise((r) => setTimeout(r, PAUSA_ENTRE_BURBUJAS_MS));
        this.presencia(destino, 'composing');
      }
    }
    this.dejarDeEscribir(jid, telefono);
    if (enviados > 0) anotar(partes.slice(0, enviados).join('\n\n'));
    return enviados > 0;
  }

  /**
   * Guarda un mensaje del número global en la bandeja de la consola
   * (BANDEJA_ROOT). No bloquea ni falla: si Firebase no responde, solo se avisa.
   */
  private registrarBandeja(jid: string, telefono: string, nombre: string, m: MensajeBandeja): void {
    if (!jid || !this.firebase?.isEnabled?.()) return;
    const ck = claveChat(jid);
    const db = this.firebase.db();
    Promise.all([
      db.ref(`${BANDEJA_ROOT}/msgs/${ck}`).transaction((v: any) => agregarMensajes(v, [m])),
      db.ref(`${BANDEJA_ROOT}/meta/${ck}`).transaction((v: any) => metaTras(v, jid, telefono, nombre, m)),
    ]).catch((e) => this.logger.warn(`[bandeja] No se pudo guardar el mensaje: ${e?.message}`));
  }

  /** Chat al que se responde: si llegó como @lid y se conoce el teléfono, el del número. */
  private destinoGlobal(jid: string, telefono?: string): string {
    const tel = String(telefono || '').replace(/\D/g, '');
    return String(jid || '').endsWith('@lid') && tel.length >= 10 ? `${tel}@s.whatsapp.net` : jid;
  }

  // ------------------------------------------------------------------
  // Ritmo humano del agente: leído, "escribiendo…" y en línea
  // ------------------------------------------------------------------

  /** Mensajes recibidos por chat, para marcarlos como leídos al empezar a responder. */
  private readonly porLeer = new Map<string, any[]>();
  /** Chats donde el agente está "escribiendo…" (se renueva: WhatsApp lo quita a los ~10 s). */
  private readonly escribiendo = new Map<string, { desde: number; timer: NodeJS.Timeout; tope: NodeJS.Timeout }>();
  private desconectarPresenciaTimer: NodeJS.Timeout | null = null;

  private presencia(destino: string, tipo: 'composing' | 'paused' | 'available' | 'unavailable'): void {
    const sock: any = this.sessions.get(WhatsappService.DEFAULT_KEY)?.sock;
    if (!sock?.sendPresenceUpdate) return;
    const p = tipo === 'available' || tipo === 'unavailable' ? sock.sendPresenceUpdate(tipo) : sock.sendPresenceUpdate(tipo, destino);
    Promise.resolve(p).catch(() => undefined);
  }

  /**
   * El agente va a responder: marca como leídos los mensajes del chat (doble
   * check azul), se pone "en línea" y muestra "escribiendo…" mientras piensa.
   */
  empezarAEscribir(jid: string, telefono?: string): void {
    const s = this.sessions.get(WhatsappService.DEFAULT_KEY);
    const sock: any = s?.sock;
    if (!s?.ready || !sock) return;
    const destino = this.destinoGlobal(jid, telefono);
    const claves = this.porLeer.get(jid);
    this.porLeer.delete(jid);
    if (claves?.length && sock.readMessages) Promise.resolve(sock.readMessages(claves)).catch(() => undefined);
    if (this.desconectarPresenciaTimer) {
      clearTimeout(this.desconectarPresenciaTimer);
      this.desconectarPresenciaTimer = null;
    }
    this.presencia(destino, 'available');
    if (sock.presenceSubscribe) Promise.resolve(sock.presenceSubscribe(destino)).catch(() => undefined);
    const previo = this.escribiendo.get(destino);
    if (previo) {
      clearInterval(previo.timer);
      clearTimeout(previo.tope);
    }
    this.presencia(destino, 'composing');
    const timer = setInterval(() => this.presencia(destino, 'composing'), 8_000);
    timer.unref?.();
    // Nunca más de 60 s "escribiendo…" (si algo falla, se apaga solo).
    const tope = setTimeout(() => this.dejarDeEscribir(jid, telefono), 60_000);
    tope.unref?.();
    this.escribiendo.set(destino, { desde: previo?.desde ?? Date.now(), timer, tope });
  }

  /** Quita "escribiendo…" y, si nadie más está en curso, sale de "en línea" a los 10 s. */
  dejarDeEscribir(jid: string, telefono?: string): void {
    const destino = this.destinoGlobal(jid, telefono);
    const e = this.escribiendo.get(destino);
    if (!e) return;
    clearInterval(e.timer);
    clearTimeout(e.tope);
    this.escribiendo.delete(destino);
    this.presencia(destino, 'paused');
    if (this.escribiendo.size === 0) {
      if (this.desconectarPresenciaTimer) clearTimeout(this.desconectarPresenciaTimer);
      this.desconectarPresenciaTimer = setTimeout(() => {
        this.desconectarPresenciaTimer = null;
        if (this.escribiendo.size === 0) this.presencia('', 'unavailable');
      }, 10_000);
      this.desconectarPresenciaTimer.unref?.();
    }
  }

  private esChatPrivado(jid: unknown): boolean {
    const j = String(jid || '');
    return /@(s\.whatsapp\.net|lid)$/.test(j) && !isJidGroup(j);
  }

  private async entregarAgente(msg: any): Promise<void> {
    const chatJid = String(msg.key?.remoteJid || '');
    const m = desenvolver(msg.message);
    if (!m || !chatJid) return;
    const texto = textoDe(m);
    const tieneImagen = !!imagenDe(m);
    if (!texto && !tieneImagen) {
      this.logger.log(`[agente] Mensaje privado sin texto ni imagen (${Object.keys(m)[0] || '?'}): se ignora.`);
      return;
    }
    const pn = pnDeClave(msg.key);
    const telefono = (/@s\.whatsapp\.net$/.test(chatJid) ? chatJid : pn).split('@')[0].split(':')[0].replace(/\D/g, '');
    // Se marcan como leídos cuando el agente empieza a responder.
    if (msg.key) {
      const lista = [...(this.porLeer.get(chatJid) || []), msg.key].slice(-20);
      this.porLeer.set(chatJid, lista);
      if (this.porLeer.size > 500) this.porLeer.delete(this.porLeer.keys().next().value as string);
    }
    const nombre = String(msg.pushName || '');
    // Bandeja de la consola: se guarda todo lo que llega, responda o no el agente.
    this.registrarBandeja(chatJid, telefono, nombre, { r: 'u', t: texto || '', ts: Date.now(), ...(tieneImagen ? { img: true as const } : {}) });
    await this.manejadorAgente!({ chatJid, telefono, texto: texto || '', tieneImagen, nombre });
  }

  /** Mensajes sin #pago que parecen un pago (para la inducción del formato). */
  alRecibirSinPago(fn: (m: MensajeSinPago) => Promise<void>): void {
    this.manejadorSinPago = fn;
  }

  /** Activa/desactiva la lectura del grupo y/o chats directos de un conjunto. */
  configurarLectura(conjunto: string, op: { grupos: string[]; chats: boolean }): void {
    const key = this.normalizeKey(conjunto);
    const grupos = new Set((op.grupos || []).filter(Boolean));
    if (!grupos.size && !op.chats) {
      this.lectura.delete(key);
      this.logger.log(`[${key}] Lectura de pagos por WhatsApp desactivada.`);
      return;
    }
    this.lectura.set(key, { conjunto, grupos, chats: !!op.chats });
    this.logger.log(`[${key}] Lectura de pagos por WhatsApp: ${grupos.size} grupo(s), chats ${op.chats ? 'sí' : 'no'}.`);
  }

  /**
   * ¿Qué hacer con este nodo entrante?
   *   - 'leer': permitido y dentro del límite por minuto.
   *   - 'encolar': permitido pero se pasó el límite (o ya hay cola): se lee después, en orden.
   *   - 'ignorar': no permitido (se confirma sin descifrar, como siempre).
   */
  /** Diagnóstico: por qué se ignoró un mensaje entrante (máx. 1 log por motivo cada 10 min). */
  private diagVisto = new Map<string, number>();
  private diagLectura(key: string, motivo: string): void {
    if (!this.lectura.has(key) && !(key === WhatsappService.DEFAULT_KEY && this.manejadorAgente)) return;
    const k = `${key}|${motivo}`;
    const ahora = Date.now();
    if (ahora - (this.diagVisto.get(k) || 0) < 10 * 60_000) return;
    this.diagVisto.set(k, ahora);
    if (this.diagVisto.size > 500) this.diagVisto.clear();
    this.logger.log(`[${key}] Mensaje entrante no leído: ${motivo}.`);
  }

  private decisionLectura(session: WhatsappSession, node: any): 'leer' | 'encolar' | 'ignorar' {
    const cfg = this.lectura.get(session.key);
    // Número global con el agente de GoPase activo: se leen sus chats privados.
    const agente = session.key === WhatsappService.DEFAULT_KEY && !!this.manejadorAgente;
    if (!cfg && !agente) return 'ignorar';
    const a = node?.attrs || {};
    const from = String(a.from || '');
    if (!from || a.category === 'peer' || a.recipient) {
      this.diagLectura(session.key, `propio/control (${a.category || (a.recipient ? 'recipient' : 'sin from')})`);
      return 'ignorar';
    }
    let permitido = false;
    if (isJidGroup(from)) permitido = !!cfg?.grupos.has(from);
    else if (/@(s\.whatsapp\.net|lid)$/.test(from)) permitido = agente || !!cfg?.chats;
    if (!permitido) {
      if (isJidGroup(from) && cfg?.grupos.size) {
        const corto = (j: string) => '…' + j.replace(/@g\.us$/, '').slice(-6);
        this.diagLectura(session.key, `grupo ${corto(from)} no es el configurado (${[...cfg.grupos].map(corto).join(', ')})`);
      } else {
        this.diagLectura(session.key, `${isJidGroup(from) ? 'grupo' : from.split('@')[1] || 'otro'} no habilitado`);
      }
      return 'ignorar';
    }
    if (agente && !isJidGroup(from)) {
      this.ultimoPrivadoGlobal = Date.now();
      this.guardarUltimoPrivado();
      this.logger.log(`[agente] Mensaje privado entrante al número global (${from.endsWith('@lid') ? 'lid' : 'pn'}${a.type ? `, ${a.type}` : ''}): se lee.`);
    }
    if (this.colasLectura.get(session.key)?.nodos.length) return 'encolar'; // respeta el orden
    const ahora = Date.now();
    const c = this.contadorLectura.get(session.key) || { inicio: ahora, n: 0 };
    if (ahora - c.inicio > 60_000) {
      c.inicio = ahora;
      c.n = 0;
    }
    c.n++;
    this.contadorLectura.set(session.key, c);
    return c.n > WhatsappService.LECTURA_MAX_MIN ? 'encolar' : 'leer';
  }

  private pasarAHandlers(session: WhatsappSession, handlers: ((node: any) => void)[], node: any) {
    for (const h of handlers) {
      try {
        h(node);
      } catch (e: any) {
        this.logger.warn(`[${session.key}] Error descifrando mensaje: ${e?.message}`);
      }
    }
  }

  /** Encola el nodo y lo lee a ritmo limitado. Si la cola está llena se confirma sin leer y se anota el descarte. */
  private encolarLectura(session: WhatsappSession, handlers: ((node: any) => void)[], node: any) {
    let q = this.colasLectura.get(session.key);
    if (!q) this.colasLectura.set(session.key, (q = { nodos: [], timer: null }));
    if (q.nodos.length >= WhatsappService.LECTURA_MAX_COLA) {
      (session.sock as any)?.sendMessageAck?.(node)?.catch?.(() => undefined);
      this.anotarDescarte(session);
      return;
    }
    if (!q.nodos.length) this.logger.warn(`[${session.key}] Muchos mensajes por leer: se ponen en cola (${WhatsappService.LECTURA_MAX_MIN}/min).`);
    q.nodos.push(node);
    if (q.timer) return;
    const cola = q;
    cola.timer = setInterval(() => {
      const siguiente = cola.nodos.shift();
      if (siguiente) this.pasarAHandlers(session, handlers, siguiente);
      if (!cola.nodos.length && cola.timer) {
        clearInterval(cola.timer);
        cola.timer = null;
        this.logger.log(`[${session.key}] Cola de lectura vacía.`);
      }
    }, Math.ceil(60_000 / WhatsappService.LECTURA_MAX_MIN));
    cola.timer.unref?.();
  }

  /** Acumula descartes y los anota cada 15 s en wsp_pagos/alertas/{conjunto} (aviso para el admin). */
  private anotarDescarte(session: WhatsappSession) {
    const cfg = this.lectura.get(session.key);
    const d = this.descartesPendientes.get(session.key) || { conjunto: cfg?.conjunto || session.key, n: 0 };
    d.n++;
    this.descartesPendientes.set(session.key, d);
    if (this.descartesTimer) return;
    this.descartesTimer = setTimeout(() => {
      this.descartesTimer = null;
      const pendientes = Array.from(this.descartesPendientes.values());
      this.descartesPendientes.clear();
      for (const p of pendientes) {
        const clave = String(p.conjunto || '').trim().toLowerCase().replace(/[.#$/\[\]]/g, '_') || 'sin_conjunto';
        const ruta = `wsp_pagos/alertas/${clave}`;
        this.logger.warn(`[${p.conjunto}] ${p.n} mensajes sin leer por cola llena.`);
        this.firebase
          .liveVal<any>(ruta)
          .then((prev) =>
            this.firebase.db().ref(ruta).set({
              conjunto: p.conjunto,
              descartados: (Number(prev?.descartados) || 0) + p.n,
              desde: prev?.desde || new Date().toISOString(),
              ultimo: new Date().toISOString(),
            }),
          )
          .catch(() => undefined);
      }
    }, 15_000);
    this.descartesTimer.unref?.();
  }

  /** Arma el MensajeEntrante (texto, remitente e imagen) y lo entrega al manejador. */
  /**
   * Comprobantes por WhatsApp: SOLO se leen fotos o PDF (comprobantes) y pasan a
   * la IA. Un texto suelto no se procesa, salvo:
   *  - el texto que el mismo remitente manda justo después de una foto/PDF sin
   *    pie (p. ej. "Lote 59 diciembre"): se usa como descripción de ese archivo;
   *  - la respuesta (cita) a un comprobante con #pago, la unidad o el mes.
   * Un archivo sin pie espera unos segundos ese texto antes de procesarse.
   */
  private async entregarEntrante(session: WhatsappSession, msg: any): Promise<void> {
    const cfg = this.lectura.get(session.key);
    const chatJid = String(msg.key?.remoteJid || '');
    if (!cfg || !chatJid) return;
    const esGrupo = !!isJidGroup(chatJid);
    if (esGrupo ? !cfg.grupos.has(chatJid) : !cfg.chats) return;

    // Solo mensajes recientes. Al reconectar (o tras actualizar Baileys, que
    // ahora sí descifra lo que antes fallaba) WhatsApp entrega mensajes viejos
    // del grupo, y se registraban como pagos nuevos de hoy.
    const ts = Number(msg.messageTimestamp?.toNumber?.() ?? msg.messageTimestamp) * 1000;
    if (Number.isFinite(ts) && ts > 0 && Date.now() - ts > WhatsappService.LECTURA_MAX_EDAD_MS) {
      this.diagLectura(session.key, `mensaje de hace ${Math.round((Date.now() - ts) / 3_600_000)} h: no se registra (antiguo)`);
      return;
    }

    const m = desenvolver(msg.message);
    if (!m) return;
    const archivo = imagenDe(m); // foto o PDF
    const texto = textoDe(m);
    const remitente = String((esGrupo ? msg.key?.participant : chatJid) || '');
    const pn = pnDeClave(msg.key, true);
    const telefono = (/@s\.whatsapp\.net$/.test(remitente) ? remitente : pn).split('@')[0].split(':')[0].replace(/\D/g, '');
    const base = { session, cfg, esGrupo, chatJid, remitente, telefono };
    const kPend = `${session.key}|${chatJid}|${remitente}`;

    if (archivo) {
      const fuente: MensajeConImagen = { ...msg, message: m };
      // Otro archivo del mismo remitente: el que estaba esperando se procesa ya.
      this.soltarPendiente(kPend);
      if (texto) return this.procesarComprobante(base, fuente, 'adjunta', texto, msg);
      const timer = setTimeout(() => {
        const p = this.comprobantesPendientes.get(kPend);
        if (!p) return;
        this.comprobantesPendientes.delete(kPend);
        p.procesar('').catch((e) => this.logger.warn(`[${session.key}] Comprobante no procesado: ${e?.message}`));
      }, WhatsappService.ESPERA_TEXTO_MS);
      (timer as any).unref?.();
      this.comprobantesPendientes.set(kPend, { timer, procesar: (t: string) => this.procesarComprobante(base, fuente, 'adjunta', t, msg) });
      return;
    }

    if (!texto) return;
    // Texto justo después de un comprobante sin pie: es su descripción.
    const pend = this.comprobantesPendientes.get(kPend);
    if (pend) {
      clearTimeout(pend.timer);
      this.comprobantesPendientes.delete(kPend);
      return pend.procesar(texto);
    }
    // Respuesta a un comprobante con #pago, la unidad o el mes (un "gracias" no
    // cuenta). Con #pago basta el usuario: «#pago Usuario: fausto.m».
    const p = parsearMensajeLibre(texto);
    const citada = /#\s?pago\b/i.test(texto) || p.unidad?.length || p.meses.length > 0 ? imagenCitada(m, chatJid) : null;
    if (citada) return this.procesarComprobante(base, citada, 'citada', texto, msg);

    // Texto suelto: no se procesa. Solo la inducción, si está activa.
    if (pareceAvisoDePago(texto) && this.manejadorSinPago) {
      this.manejadorSinPago({ conjunto: cfg.conjunto, esGrupo, chatJid, responderA: remitente || chatJid, telefono, tipo: 'texto' }).catch((e) =>
        this.logger.warn(`[${session.key}] Inducción no enviada: ${e?.message}`),
      );
    }
  }

  /** Procesa ya el comprobante que esperaba texto (llegó otro archivo del mismo remitente). */
  private soltarPendiente(k: string): void {
    const p = this.comprobantesPendientes.get(k);
    if (!p) return;
    clearTimeout(p.timer);
    this.comprobantesPendientes.delete(k);
    p.procesar('').catch((e) => this.logger.warn(`[pagos-wsp] Comprobante no procesado: ${e?.message}`));
  }

  /** Descarga el comprobante (foto o PDF) y lo entrega al servicio de pagos. */
  private async procesarComprobante(
    b: { session: WhatsappSession; cfg: { conjunto: string }; esGrupo: boolean; chatJid: string; remitente: string; telefono: string },
    fuente: MensajeConImagen,
    origen: OrigenImagen,
    texto: string,
    msg: any,
  ): Promise<void> {
    let buffer: Buffer | null = null;
    try {
      buffer = (await downloadMediaMessage(
        fuente as any,
        'buffer',
        {},
        { logger: pino({ level: 'silent' }) as any, reuploadRequest: b.session.sock!.updateMediaMessage },
      )) as Buffer;
    } catch (e: any) {
      this.logger.warn(`[${b.session.key}] No se pudo descargar el comprobante (${origen}): ${e?.message}`);
    }
    await this.manejadorEntrantes!({
      conjunto: b.cfg.conjunto,
      sesion: b.session.key,
      id: String(msg.key?.id || ''),
      clave: msg.key,
      esGrupo: b.esGrupo,
      chatJid: b.chatJid,
      responderA: b.remitente || b.chatJid,
      telefono: b.telefono,
      texto,
      imagen: buffer,
      imagenOrigen: buffer ? origen : undefined,
    });
  }

  /** Sesión PROPIA del conjunto (sin caer en la por defecto) si está lista. */
  private sesionPropia(conjunto: string): WhatsappSession | null {
    const s = this.sessions.get(this.normalizeKey(conjunto));
    return s && s.ready && s.sock ? s : null;
  }

  /**
   * Grupos en los que está el número vinculado del conjunto (nombre y número de
   * participantes), para que la administración elija el de pagos sin depender
   * de un enlace. Se excluyen las comunidades (solo agrupan grupos).
   */
  async gruposDelNumero(conjunto: string): Promise<{ ok: true; grupos: Array<{ jid: string; nombre: string; participantes: number }> } | { ok: false; message: string }> {
    const session = this.sesionPropia(conjunto);
    if (!session) return { ok: false, message: 'Vincula primero el WhatsApp del conjunto (Configuración > WhatsApp).' };
    try {
      const todos: Record<string, any> = (await (session.sock as any).groupFetchAllParticipating()) || {};
      const grupos = Object.values(todos)
        .filter((g: any) => g?.id && !g?.isCommunity)
        .map((g: any) => ({ jid: String(g.id), nombre: String(g.subject || 'Grupo sin nombre'), participantes: Array.isArray(g.participants) ? g.participants.length : 0 }))
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
      return { ok: true, grupos };
    } catch (e: any) {
      this.logger.warn(`[${session.key}] No se pudieron listar los grupos: ${e?.message}`);
      return { ok: false, message: 'No se pudieron consultar los grupos del WhatsApp del conjunto. Intenta de nuevo.' };
    }
  }

  /** El número vinculado del conjunto se une a un grupo por su enlace de invitación. */
  async unirseAGrupo(conjunto: string, enlace: string): Promise<{ ok: true; jid: string; nombre: string } | { ok: false; message: string }> {
    const session = this.sesionPropia(conjunto);
    if (!session) return { ok: false, message: 'Vincula primero el WhatsApp del conjunto (Configuración > WhatsApp).' };
    const code = String(enlace || '').match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{10,})/)?.[1];
    if (!code) return { ok: false, message: 'El enlace no parece un enlace de invitación de grupo (https://chat.whatsapp.com/...).' };
    const sock: any = session.sock;
    try {
      const info = await sock.groupGetInviteInfo(code);
      const jid = String(info?.id || '');
      const nombre = String(info?.subject || 'Grupo');
      if (!jid) return { ok: false, message: 'El enlace del grupo no es válido o expiró.' };
      // ¿Ya es miembro?
      try {
        await sock.groupMetadata(jid);
        return { ok: true, jid, nombre };
      } catch {
        /* no es miembro todavía */
      }
      const unido = await sock.groupAcceptInvite(code);
      if (!unido) return { ok: false, message: 'El grupo requiere aprobación: acepta la solicitud de unión en WhatsApp y vuelve a guardar.' };
      return { ok: true, jid: String(unido || jid), nombre };
    } catch (e: any) {
      return { ok: false, message: `No se pudo unir al grupo: ${e?.message || 'enlace inválido o expirado'}.` };
    }
  }

  /** Versión de WhatsApp Web vigente (caché de 6 h; si falla la consulta, la última conocida). */
  private waVersionCache: { version: WaVersion; at: number } | null = null;
  private async versionWhatsapp(): Promise<WaVersion | undefined> {
    const ahora = Date.now();
    if (this.waVersionCache && ahora - this.waVersionCache.at < 6 * 3600_000) return this.waVersionCache.version;
    const b: any = Baileys;
    const buscadores = [b.fetchLatestWaWebVersion, b.fetchLatestBaileysVersion]
      .filter((f) => typeof f === 'function')
      .map((f) => () => f({}));
    const r = await resolverWaVersion({ env: process.env.WHATSAPP_WEB_VERSION, buscadores }).catch(() => null);
    if (r) {
      if (!this.waVersionCache || this.waVersionCache.version.join('.') !== r.version.join('.')) {
        this.logger.log(`Versión de WhatsApp Web: ${r.version.join('.')} (${r.origen}).`);
      }
      this.waVersionCache = { version: r.version, at: ahora };
      // Se guarda para la próxima instancia: si al arrancar la consulta falla,
      // la versión del paquete hace que WhatsApp cierre con 405 y no hay QR.
      if (this.firebase.isEnabled()) {
        this.firebase.db().ref(WA_VERSION_RTDB).set({ v: r.version.join(','), at: ahora }).catch(() => undefined);
      }
      return r.version;
    }
    if (this.waVersionCache) return this.waVersionCache.version;
    // Consulta fallida (pasa al arrancar una instancia nueva): última versión que sirvió.
    const guardada = this.firebase.isEnabled()
      ? parseWaVersion((await this.firebase.db().ref(WA_VERSION_RTDB).get().catch(() => null))?.val()?.v)
      : null;
    if (guardada) {
      this.logger.warn(`No se pudo consultar la versión de WhatsApp Web: se usa la última conocida ${guardada.join('.')}.`);
      // Caché corta: se vuelve a consultar la vigente en 10 min.
      this.waVersionCache = { version: guardada, at: ahora - 6 * 3600_000 + 10 * 60_000 };
      return guardada;
    }
    this.logger.warn(`No se pudo obtener la versión vigente de WhatsApp Web: se usa la de respaldo ${WA_VERSION_RESPALDO.join('.')}.`);
    this.waVersionCache = { version: WA_VERSION_RESPALDO, at: ahora - 6 * 3600_000 + 10 * 60_000 };
    return WA_VERSION_RESPALDO;
  }

  /** Responde a un JID (chat privado del remitente) desde la sesión del conjunto. */
  async responder(conjunto: string, jid: string, texto: string): Promise<boolean> {
    const key = this.normalizeKey(conjunto);
    if (!jid || !String(texto || '').trim()) return false;
    // La sesión se cae y reconecta sola (~6 s): se espera en vez de perder la respuesta.
    let session = this.sesionPropia(conjunto);
    for (let i = 0; !session && i < 15; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      session = this.sesionPropia(conjunto);
    }
    if (!session) {
      this.logger.warn(`[${key}] No se pudo responder a ${jid}: la sesión no está conectada.`);
      return false;
    }
    try {
      const exp = this.temporales.de(session.key, jid);
      const sent = await session.sock!.sendMessage(jid, { text: texto }, exp ? { ephemeralExpiration: exp } : undefined);
      // Se sigue la entrega como cualquier envío: recibos en el log y reenvío si no llega.
      if (sent?.key?.id && sent.message) {
        this.store.registrarEnvio({ sesion: session.key, conjunto: key, to: jid, id: sent.key.id, message: sent.message, tipo: 'texto' });
      }
      this.logger.log(`[${session.key}] Respuesta enviada a …${jid.split('@')[0].slice(-4)}@${jid.split('@')[1] || ''} (${sent?.key?.id || 'sin id'}).`);
      return true;
    } catch (e: any) {
      this.logger.warn(`[${session.key}] No se pudo responder a ${jid}: ${e?.message}`);
      return false;
    }
  }

  /** Reacciona a un mensaje (✅ en el grupo de pagos). */
  async reaccionar(conjunto: string, clave: any, emoji: string): Promise<void> {
    const session = this.sesionPropia(conjunto);
    if (!session || !clave?.remoteJid) return;
    await session.sock!.sendMessage(clave.remoteJid, { react: { text: emoji, key: clave } }).catch(() => undefined);
  }

  /**
   * Cierra la sesión del conjunto, borra sus credenciales y arranca una nueva
   * conexión que generará un QR nuevo (para vincular otro número).
   */
  async relogin(conjunto?: string | null): Promise<void> {
    const key = this.normalizeKey(conjunto);
    const { session } = this.ensureSession(key);
    this.logger.warn(
      `[${key}] Relogin solicitado: cerrando sesión y limpiando credenciales...`,
    );
    if (key === WhatsappService.DEFAULT_KEY) {
      this.conectadoDesdeGlobal = 0;
      this.cierreGlobalEsperadoHasta = Date.now() + 15_000;
      this.registrarEventoGlobal('reiniciado');
    }
    session.stopped = false;
    session.autoRestore = false;
    session.ready = false;
    session.currentQr = null;
    // Relogin vuelve al método por defecto (QR). Si el admin quiere código,
    // usará getPairingCode después.
    session.usePairing = false;
    session.pairingPhone = null;
    session.pairingCode = null;

    try {
      await session.sock?.logout();
    } catch {
      // no-op
    }
    try {
      await session.sock?.end(undefined);
    } catch {
      // no-op
    }
    session.sock = null;

    if (session.clearSession) {
      await session.clearSession().catch((e) =>
        this.logger.error(`[${key}] Error limpiando sesión: ${e?.message}`),
      );
    } else {
      await clearFirebaseSession(this.firebase, session.sessionKey).catch(
        () => undefined,
      );
    }

    await this.connect(session);
  }

  /**
   * Desvincula el WhatsApp de un conjunto: cierra la sesión, borra sus
   * credenciales de la hoja y la deja APAGADA (a diferencia de relogin, no
   * genera un QR nuevo ni reconecta). Elimina la sesión del mapa.
   *
   * Tras desvincular, los envíos del conjunto vuelven al fallback de la sesión
   * por defecto (número global), igual que un conjunto que nunca vinculó.
   */
  async unlink(conjunto?: string | null): Promise<void> {
    const key = this.normalizeKey(conjunto);
    const session = this.sessions.get(key);
    if (!session) {
      // Nada vinculado en memoria; aun así, borramos el registro persistido.
      await clearFirebaseSession(this.firebase, this.rowKeyFor(key)).catch(
        () => undefined,
      );
      this.logger.log(`[${key}] Desvinculación: no había sesión activa en memoria.`);
      return;
    }

    this.logger.warn(`[${key}] Desvinculación solicitada: cerrando y apagando sesión.`);
    if (key === WhatsappService.DEFAULT_KEY) {
      this.conectadoDesdeGlobal = 0;
      this.registrarEventoGlobal('desvinculado');
    }
    // Antes de cerrar: evita que el handler de cierre del socket reconecte.
    session.stopped = true;
    session.ready = false;
    session.currentQr = null;

    try {
      await session.sock?.logout();
    } catch {
      // no-op
    }
    try {
      await session.sock?.end(undefined);
    } catch {
      // no-op
    }
    session.sock = null;

    if (session.clearSession) {
      await session.clearSession().catch((e) =>
        this.logger.error(`[${key}] Error limpiando sesión: ${e?.message}`),
      );
    } else {
      await clearFirebaseSession(this.firebase, session.sessionKey).catch(
        () => undefined,
      );
    }

    // Quitar del mapa: queda apagada. No se reconecta ni se genera QR nuevo.
    this.sessions.delete(key);
  }

  // ---------------------------------------------------------------------------
  // Envío de mensajes (enrutado por conjunto, con fallback a la sesión default)
  // ---------------------------------------------------------------------------

  /**
   * Resuelve el socket a usar para enviar según el canal (ver remitente.rules):
   * 'conjunto' = el del conjunto y, si no, el de GoPase; 'gopase' = el de
   * GoPase y, si no, el del conjunto; 'soloConjunto' = solo el del conjunto.
   */
  private resolveSenderSession(conjunto?: string | null, canal: CanalWsp = 'conjunto'): WhatsappSession | null {
    const candidatas = sesionesCandidatas(this.normalizeKey(conjunto), canal);
    for (const [i, k] of candidatas.entries()) {
      const s = this.sessions.get(k);
      if (s?.ready && s.sock) {
        if (i > 0) this.logger.debug(`[${candidatas[0]}] no está conectada; se envía por [${k}] (canal ${canal}).`);
        return s;
      }
    }
    return null;
  }

  /**
   * ¿El conjunto tiene SU número vinculado? Conectado, o reconectando sin pedir
   * QR/código (un reinicio o corte breve no debe frenar un envío masivo: la
   * cola espera a que vuelva).
   */
  conjuntoVinculado(conjunto?: string | null): boolean {
    const key = this.normalizeKey(conjunto);
    if (key === WhatsappService.DEFAULT_KEY) return false;
    const s = this.sessions.get(key);
    if (!s || s.stopped) return false;
    if (s.ready && s.sock) return true;
    return !s.currentQr && !s.pairingCode && (s.connecting || s.waitingLock || s.lockHeld);
  }

  /** ¿Hay una sesión conectada para enviar por este canal? */
  puedeEnviar(conjunto?: string | null, canal: CanalWsp = 'conjunto'): boolean {
    return !!this.resolveSenderSession(conjunto, canal);
  }

  /** Envía texto. Devuelve true si salió. Ver `sendMessageDetailed` para el motivo. */
  async sendMessage(
    phone: string | number,
    text: string,
    conjunto?: string | null,
    canal: CanalWsp = 'conjunto',
  ): Promise<boolean> {
    return (await this.sendMessageDetailed(phone, text, conjunto, canal)).ok;
  }

  async sendMessageDetailed(
    phone: string | number,
    text: string,
    conjunto?: string | null,
    canal: CanalWsp = 'conjunto',
  ): Promise<SendResult> {
    return this.deliver(phone, { text }, conjunto, canal);
  }

  /**
   * Envía una imagen por WhatsApp. Acepta la imagen como URL (imageUrl) o como
   * base64 (imageBase64). Si se pasa una URL de Google Drive se intenta
   * normalizar a un enlace de descarga directa.
   */
  async sendImage(
    phone: string | number,
    opts: { imageUrl?: string; imageBase64?: string; caption?: string },
    conjunto?: string | null,
    canal: CanalWsp = 'conjunto',
  ): Promise<boolean> {
    return (await this.sendImageDetailed(phone, opts, conjunto, canal)).ok;
  }

  async sendImageDetailed(
    phone: string | number,
    opts: { imageUrl?: string; imageBase64?: string; caption?: string },
    conjunto?: string | null,
    canal: CanalWsp = 'conjunto',
  ): Promise<SendResult> {
    if (!this.resolveSenderSession(conjunto, canal)) {
      this.logger.warn('WhatsApp no está listo. Imagen no enviada.');
      return { ok: false, reason: 'sin_sesion' };
    }

    let buffer: Buffer | null = null;
    if (opts.imageBase64) {
      const clean = opts.imageBase64.replace(/^data:image\/\w+;base64,/, '');
      try {
        buffer = Buffer.from(clean, 'base64');
      } catch {
        buffer = null;
      }
    } else if (opts.imageUrl) {
      buffer = await this.downloadImage(this.normalizeDriveUrl(opts.imageUrl));
    }

    if (!buffer || buffer.length === 0) {
      // Si no se logró obtener la imagen pero hay caption, al menos manda el texto.
      if (opts.caption) return this.deliver(phone, { text: opts.caption }, conjunto, canal);
      this.logger.warn('No se pudo obtener la imagen a enviar.');
      return { ok: false, reason: 'error', error: 'No se pudo obtener la imagen.' };
    }

    return this.deliver(phone, { image: buffer, caption: opts.caption || undefined }, conjunto, canal);
  }

  /**
   * Envío común: resuelve la sesión, normaliza el número, verifica que tenga
   * WhatsApp (onWhatsApp, con caché) y envía. Antes un número sin WhatsApp se
   * contaba como "enviado".
   */
  private async deliver(
    phone: string | number,
    content: { text: string } | { image: Buffer; caption?: string },
    conjunto?: string | null,
    canal: CanalWsp = 'conjunto',
  ): Promise<SendResult> {
    // Nunca enviar un mensaje de texto vacío (llega como burbuja en blanco).
    if ('text' in content && !String(content.text ?? '').trim()) {
      this.logger.warn(`Mensaje vacío para ${phone}: no se envía.`);
      return { ok: false, reason: 'texto_vacio', error: 'El mensaje está vacío.' };
    }
    const session = this.resolveSenderSession(conjunto, canal) ?? (await this.esperarSesion(conjunto, canal));
    if (!session) {
      this.logger.warn('WhatsApp no está listo. Mensaje no enviado.');
      return { ok: false, reason: 'sin_sesion' };
    }
    let jid: string;
    try {
      jid = this.toJid(phone);
    } catch (e: any) {
      this.logger.warn(`Número inválido "${phone}": ${e?.message}`);
      return { ok: false, reason: 'numero_invalido', error: e?.message };
    }
    // Tope diario del número (antes de consultar a WhatsApp: la consulta también cuenta como actividad).
    const cupo = await this.reservarCupo(session.key, canal);
    if (!cupo.ok) {
      this.logger.warn(`[${session.key}] ${cupo.motivo}`);
      return { ok: false, reason: 'tope', error: cupo.motivo };
    }
    const verificado = await this.checkOnWhatsapp(session, jid);
    if (verificado === null) {
      this.liberarCupo(session.key, cupo.dia, canal);
      this.logger.warn(`El número ${phone} no tiene WhatsApp. No se envía.`);
      return { ok: false, reason: 'sin_whatsapp' };
    }
    try {
      const exp = this.temporales.de(session.key, verificado, jid);
      const sent = await session.sock!.sendMessage(verificado, content as any, exp ? { ephemeralExpiration: exp } : undefined);
      const messageId = sent?.key?.id || undefined;
      // Se guarda el mensaje YA (no depende de messages.upsert) para poder
      // reenviarlo si el destinatario lo pide, y se empieza a seguir su entrega.
      // No bloquea: la escritura a RTDB va en un lote en segundo plano.
      if (messageId && sent?.message) {
        this.store.registrarEnvio({
          sesion: session.key,
          conjunto: this.normalizeKey(conjunto),
          to: verificado,
          id: messageId,
          message: sent.message,
          tipo: 'image' in content ? 'imagen' : 'texto',
        });
      }
      this.logger.log(`[${session.key}] ${'image' in content ? 'Imagen' : 'Mensaje'} enviado a ${phone}`);
      return { ok: true, messageId };
    } catch (error: any) {
      this.liberarCupo(session.key, cupo.dia, canal);
      this.logger.error(`Error enviando a ${phone}: ${error?.message}`);
      return { ok: false, reason: 'error', error: error?.message };
    }
  }

  /**
   * Si la sesión está conectando o esperando el candado (p. ej. los segundos
   * de un deploy en que la conexión pasa de una instancia a otra), espera hasta
   * `maxMs` a que quede lista en lugar de fallar el envío.
   */
  private async esperarSesion(conjunto?: string | null, canal: CanalWsp = 'conjunto', maxMs = 20_000): Promise<WhatsappSession | null> {
    const enTransito = (s?: WhatsappSession) => !!s && !s.stopped && (s.connecting || s.waitingLock || (s.lockHeld && !s.ready));
    const candidatas = sesionesCandidatas(this.normalizeKey(conjunto), canal);
    if (!candidatas.some((k) => enTransito(this.sessions.get(k)))) return null;
    const hasta = Date.now() + maxMs;
    while (Date.now() < hasta && !this.shuttingDown) {
      await new Promise((r) => setTimeout(r, 500));
      const s = this.resolveSenderSession(conjunto, canal);
      if (s) return s;
    }
    return null;
  }

  /**
   * Reenvía un mensaje con su MISMO id (WhatsApp lo trata como el mismo
   * mensaje: el destinatario no ve duplicados). Solo si la sesión que lo envió
   * está conectada y el mensaje sigue guardado.
   */
  private async reenviar(e: Entrega): Promise<boolean> {
    const session = this.sessions.get(e.sesion);
    if (!session?.ready || !session.sock) return false;
    const msg = await this.store.get(e.sesion, e.id);
    if (!msg) return false;
    try {
      await session.sock.relayMessage(e.to, msg, { messageId: e.id });
      this.store.marcarReintento(e.id);
      this.logger.log(`[${e.sesion}] Reenvío ${e.reintentos}/${this.store.maxReintentos} del mensaje ${e.id}.`);
      return true;
    } catch (err: any) {
      this.logger.warn(`[${e.sesion}] Reenvío de ${e.id} falló: ${err?.message}`);
      return false;
    }
  }

  /** Revisión periódica: reenvía los que no se entregaron y marca los vencidos. */
  private async revisarEntregas(): Promise<void> {
    const pendientes = this.store.revisar();
    for (const e of pendientes) {
      await this.reenviar(e);
      // Pausa corta entre reenvíos (mismo criterio que los envíos masivos).
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /** Estado de entrega de los mensajes de un día (yyyymmdd), por conjunto. */
  async listarEntregas(fecha: string, conjunto?: string | null) {
    return this.store.listar(fecha, conjunto ? this.normalizeKey(conjunto) : null);
  }

  /** Caché de onWhatsApp: número -> jid verificado (o null si no tiene WhatsApp). */
  private readonly waCheckCache = new Map<string, { jid: string | null; at: number }>();
  private static readonly WA_CHECK_TTL_OK_MS = 24 * 3600_000;
  private static readonly WA_CHECK_TTL_NO_MS = 6 * 3600_000;

  /**
   * Devuelve el jid con el que WhatsApp reconoce el número, o null si el número
   * no tiene WhatsApp. Si la verificación falla (red/protocolo), devuelve el
   * jid original para no bloquear el envío.
   */
  private async checkOnWhatsapp(session: WhatsappSession, jid: string): Promise<string | null> {
    const now = Date.now();
    const hit = this.waCheckCache.get(jid);
    if (hit) {
      const ttl = hit.jid ? WhatsappService.WA_CHECK_TTL_OK_MS : WhatsappService.WA_CHECK_TTL_NO_MS;
      if (now - hit.at < ttl) return hit.jid;
    }
    try {
      const res = await session.sock!.onWhatsApp(jid);
      const r = Array.isArray(res) ? res[0] : undefined;
      if (!r) return jid; // respuesta vacía: no concluyente
      const value = r.exists ? String(r.jid || jid) : null;
      if (this.waCheckCache.size > 5000) this.waCheckCache.clear();
      this.waCheckCache.set(jid, { jid: value, at: now });
      return value;
    } catch (e: any) {
      this.logger.debug(`onWhatsApp falló para ${jid}: ${e?.message}`);
      return jid;
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers (sin cambios de comportamiento)
  // ---------------------------------------------------------------------------

  /**
   * Normaliza un teléfono a JID de WhatsApp.
   *   - "+<cc>..." o "00<cc>...": se respeta el indicativo internacional.
   *   - 10 dígitos sin indicativo: se antepone WHATSAPP_DEFAULT_CC (57 = Colombia).
   *   - Resto: se asume que ya trae indicativo. Fuera de 10..15 dígitos => inválido.
   */
  private toJid(phone: string | number): string {
    const raw = String(phone == null ? '' : phone).trim();
    let digits = raw.replace(/\D/g, '');
    if (!digits) throw new Error('Número de WhatsApp vacío');
    const internacional = raw.startsWith('+') || digits.startsWith('00');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (!internacional && digits.length === 10) {
      const cc = String(process.env.WHATSAPP_DEFAULT_CC || '57').replace(/\D/g, '') || '57';
      digits = `${cc}${digits}`;
    }
    if (digits.length < 10 || digits.length > 15) {
      throw new Error(`longitud inválida (${digits.length} dígitos)`);
    }
    return `${digits}@s.whatsapp.net`;
  }

  /** Hosts desde los que se aceptan imágenes (comprobantes y noticias en Google Drive). */
  private static readonly IMAGE_HOSTS = [
    'drive.google.com',
    'docs.google.com',
    'drive.usercontent.google.com',
  ];
  private static readonly IMAGE_HOST_SUFFIXES = ['.googleusercontent.com'];
  /** Tope de tamaño de una imagen descargada. */
  private static readonly IMAGE_MAX_BYTES = 10 * 1024 * 1024;

  private isAllowedImageUrl(u: URL): boolean {
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      WhatsappService.IMAGE_HOSTS.includes(host) ||
      WhatsappService.IMAGE_HOST_SUFFIXES.some((suf) => host.endsWith(suf))
    );
  }

  /**
   * Descarga una imagen (p. ej. el comprobante en Google Drive) como Buffer, o
   * null si falla.
   *
   * Seguridad: antes descargaba CUALQUIER URL recibida por un endpoint público
   * (SSRF: peticiones a la red interna; y sin tope de tamaño). Ahora:
   *   - Solo https y hosts de Google Drive (lista blanca), también en cada
   *     redirección (se siguen a mano, máx. 5).
   *   - Tope de 10 MB (por Content-Length y mientras se lee el cuerpo).
   *   - Debe ser una imagen (Content-Type image/*).
   */
  private async downloadImage(url: string): Promise<Buffer | null> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 20000);
    try {
      let current: URL;
      try {
        current = new URL(url);
      } catch {
        this.logger.warn(`URL de imagen inválida: ${url}`);
        return null;
      }
      let res: Response | null = null;
      for (let hop = 0; hop <= 5; hop++) {
        if (!this.isAllowedImageUrl(current)) {
          this.logger.warn(`Imagen rechazada: host no permitido (${current.hostname}).`);
          return null;
        }
        res = await fetch(current, { signal: controller.signal, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          if (!loc) return null;
          current = new URL(loc, current);
          res = null;
          continue;
        }
        break;
      }
      if (!res) {
        this.logger.warn(`Demasiadas redirecciones descargando la imagen: ${url}`);
        return null;
      }
      if (!res.ok) {
        this.logger.warn(`No se pudo descargar la imagen (${res.status}): ${url}`);
        return null;
      }
      const tipo = String(res.headers.get('content-type') || '').toLowerCase();
      if (tipo && !tipo.startsWith('image/')) {
        this.logger.warn(`El recurso no es una imagen (${tipo}): ${url}`);
        return null;
      }
      const declarado = Number(res.headers.get('content-length') || 0);
      if (declarado > WhatsappService.IMAGE_MAX_BYTES) {
        this.logger.warn(`Imagen demasiado grande (${declarado} bytes): ${url}`);
        return null;
      }
      if (!res.body) return null;
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > WhatsappService.IMAGE_MAX_BYTES) {
          controller.abort();
          this.logger.warn(`Imagen supera ${WhatsappService.IMAGE_MAX_BYTES} bytes: ${url}`);
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    } catch (e: any) {
      this.logger.error(`Error descargando imagen: ${e?.message}`);
      return null;
    } finally {
      clearTimeout(t);
    }
  }

  /**
   * Convierte enlaces de Google Drive a una URL de descarga directa de la
   * imagen. Soporta formatos comunes: /file/d/<id>/view, ?id=<id>,
   * lh3.googleusercontent.com/d/<id>. Si no reconoce el patrón, devuelve la URL tal cual.
   */
  private normalizeDriveUrl(url: string): string {
    if (!url) return url;
    if (url.includes('googleusercontent.com')) return url;

    const idFromPath = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const idFromQuery = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    const id = idFromPath?.[1] || idFromQuery?.[1];
    if (id) return `https://drive.google.com/uc?export=download&id=${id}`;
    return url;
  }
}
