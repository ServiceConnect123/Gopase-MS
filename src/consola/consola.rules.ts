/**
 * Consola del superadmin: reglas puras (sin Firebase ni WhatsApp) para poder
 * probarlas con `node --test` (ver test/consola.test.js).
 *
 * - Estado del plan de un conjunto: mismo cálculo que el bloqueo (billing/subscription-dates).
 * - Estado del WhatsApp propio de un conjunto.
 * - Alertas (por conjunto y generales).
 * - Casos que el agente pasó a una persona.
 * - Ajustes de la consola (RTDB config/consola).
 * - Nunca se devuelven teléfonos completos de residentes: solo los últimos 4 dígitos.
 */
import { cobroDeConjunto, baseDeCobro } from '../billing/subscription-dates';
import { msDeDiaEntre, usuarioPorTelefono } from '../agente/agente.rules';
import { Atiende, AutorBandeja, MAX_CHATS_LISTA, quienAtiende } from '../whatsapp/bandeja-global.rules';

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

// ---------------------------------------------------------------------------
// Teléfonos
// ---------------------------------------------------------------------------

/** '…1234' con los últimos 4 dígitos (acepta JID o número con formato). null si no hay 4 dígitos. */
export function enmascararTelefono(t: unknown): string | null {
  const d = String(t ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
  return d.length >= 4 ? `…${d.slice(-4)}` : null;
}

/** Dígitos del teléfono de un chat privado (@s.whatsapp.net). '' si es @lid, grupo u otro. */
export function telefonoDeChat(jid: unknown): string {
  const j = String(jid ?? '');
  if (!/@s\.whatsapp\.net$/.test(j)) return '';
  return j.split('@')[0].split(':')[0].replace(/\D/g, '');
}

/**
 * JID del chat sin el teléfono completo: '…2233@s.whatsapp.net'. Los @lid no son
 * teléfonos y se dejan igual. Para responder se usa el id del caso, no este valor.
 */
export function chatPublico(jid: unknown): string {
  const j = String(jid ?? '');
  const tel = telefonoDeChat(j);
  return tel ? `${enmascararTelefono(tel) || '…'}@s.whatsapp.net` : j;
}

/** Misma clave que usa el agente para `agente/pausas` y `agente/chats`. */
export function chatKey(jid: unknown): string {
  return String(jid || '').replace(/[.#$/\[\]]/g, '_');
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export type EstadoPlan = 'al_dia' | 'vencido' | 'prueba' | 'sin_plan';

export interface PlanConjunto {
  estado: EstadoPlan;
  nombre: string | null;
  /** YYYY-MM-DD: último día con acceso (fecha de pago + días de gracia). */
  venceEl: string | null;
  /** Fase del cobro tal como la aplica el bloqueo: 'al_dia' | 'gracia' | 'vencido'. null sin fechas. */
  fase: 'al_dia' | 'gracia' | 'vencido' | null;
  /** YYYY-MM-DD: día en que le toca pagar. */
  fechaPago: string | null;
  /** Días de hoy al vencimiento (negativo = ya venció). */
  diasParaVencimiento: number | null;
  /** Días de hoy a la fecha de pago (negativo = ya pasó). */
  diasParaPago: number | null;
}

/**
 * Estado del plan de un conjunto (nodo de mirror/conjuntos). `nombrePlan` es el
 * nombre del plan asignado (mirror/planes/<planId>), si se conoce.
 *  - sin_plan: no tiene fechas de cobro (ni pagadoHasta ni prueba).
 *  - vencido:  pasó el vencimiento (acceso cortado), esté o no en prueba.
 *  - prueba:   en prueba gratis y sin vencer.
 *  - al_dia:   con acceso (incluye la gracia: `fase` = 'gracia').
 */
export function estadoPlan(conj: any, nombrePlan: string | null, hoy: Date = new Date()): PlanConjunto {
  const nombre = String(nombrePlan ?? '').trim() || null;
  const cobro = baseDeCobro(conj) ? cobroDeConjunto(conj, hoy) : null;
  if (!cobro) {
    return { estado: 'sin_plan', nombre, venceEl: null, fase: null, fechaPago: null, diasParaVencimiento: null, diasParaPago: null };
  }
  const estado: EstadoPlan = cobro.fase === 'vencido' ? 'vencido' : conj?.trial === true ? 'prueba' : 'al_dia';
  return {
    estado,
    nombre,
    venceEl: cobro.vencimiento,
    fase: cobro.fase,
    fechaPago: cobro.fechaPago,
    diasParaVencimiento: cobro.diasParaVencimiento,
    diasParaPago: cobro.diasParaPago,
  };
}

// ---------------------------------------------------------------------------
// WhatsApp del conjunto
// ---------------------------------------------------------------------------

export type EstadoWspConjunto = 'conectado' | 'sin_vincular' | 'desconectado' | 'sin_sesion';

export interface SesionResumen {
  key: string;
  conectado: boolean;
  esperandoQr: boolean;
  lecturaPagos: { grupos: number; chats: boolean } | null;
}

/**
 * Estado del número propio del conjunto:
 *  - conectado:    sesión lista en este servidor.
 *  - sin_vincular: la sesión está pidiendo QR o código (nadie la ha vinculado).
 *  - desconectado: tiene credenciales guardadas pero no está conectada.
 *  - sin_sesion:   nunca vinculó su número (sus mensajes salen por el global).
 */
export function estadoWhatsappConjunto(sesion: SesionResumen | null | undefined, tieneCredenciales: boolean): EstadoWspConjunto {
  if (sesion?.conectado) return 'conectado';
  if (sesion?.esperandoQr) return 'sin_vincular';
  if (tieneCredenciales) return 'desconectado';
  return 'sin_sesion';
}

// ---------------------------------------------------------------------------
// Alertas
// ---------------------------------------------------------------------------

const dias = (n: number) => `${n} ${n === 1 ? 'día' : 'días'}`;
const horasTxt = (n: number) => `${n} ${n === 1 ? 'hora' : 'horas'}`;

/** Textos cortos de alerta de un conjunto (para la tarjeta del conjunto). */
export function alertasConjunto(op: {
  plan: PlanConjunto;
  whatsapp: EstadoWspConjunto;
  tieneAdmin: boolean;
  /** false: sin método de recaudo activo ni pasarela; el propietario no tiene cómo pagar. */
  tieneMedioPago?: boolean;
}): string[] {
  const a: string[] = [];
  const p = op.plan;
  if (p.estado === 'vencido' && p.diasParaVencimiento != null) {
    const n = Math.max(1, -p.diasParaVencimiento);
    a.push(`Plan vencido hace ${dias(n)}`);
  } else if (p.fase === 'gracia' && p.venceEl) {
    a.push(p.estado === 'prueba' ? `Prueba terminada: se corta el ${p.venceEl}` : `Pago del plan pendiente: se corta el ${p.venceEl}`);
  } else if (p.estado === 'prueba' && p.diasParaPago != null && p.diasParaPago <= 3) {
    // diasParaPago = días hasta el día siguiente al último día de prueba.
    const restantes = p.diasParaPago - 1;
    a.push(restantes <= 0 ? 'La prueba termina hoy' : `La prueba termina en ${dias(restantes)}`);
  } else if (p.estado === 'sin_plan') {
    a.push('Sin fechas de plan');
  }
  if (op.whatsapp === 'sin_vincular') a.push('WhatsApp sin vincular');
  if (op.whatsapp === 'desconectado') a.push('WhatsApp desconectado');
  if (!op.tieneAdmin) a.push('Sin administrador registrado');
  if (op.tieneMedioPago === false) a.push('Sin método de pago ni pasarela');
  return a;
}

export type NivelAlerta = 'alta' | 'media' | 'baja';
export interface AlertaConsola {
  tipo: 'whatsapp' | 'agente' | 'plan' | 'errores';
  nivel: NivelAlerta;
  titulo: string;
  detalle: string;
  conjunto: string | null;
  ruta: string;
}

export const RUTAS = {
  whatsapp: '/consola/whatsapp',
  cobros: '/consola/cobros',
  errores: '/consola/errores',
  conjunto: (id: string) => `/consola/conjuntos?c=${encodeURIComponent(id)}`,
};

/**
 * Alertas generales de la consola, ordenadas por nivel (alta primero).
 * `ahora` en ms; `ultimoPrivado` en ms (null si no se conoce).
 */
export function armarAlertas(op: {
  ahora: number;
  ajustes: AjustesConsola;
  global: { conectado: boolean; ultimoPrivado: number | null; caidasUltimaHora: number };
  entregas: ResumenEntregas;
  casosAbiertos: number;
  conjuntos: Array<{ id: string; nombre: string; plan: PlanConjunto; whatsapp: EstadoWspConjunto }>;
  errores?: { total: number; graves: number } | null;
}): AlertaConsola[] {
  const out: AlertaConsola[] = [];
  const g = op.global;
  if (!g.conectado) {
    out.push({
      tipo: 'whatsapp', nivel: 'alta', titulo: 'WhatsApp global desconectado',
      detalle: 'El número de GoPase no está conectado: el agente no responde y los mensajes que salen por el global no se envían.',
      conjunto: null, ruta: RUTAS.whatsapp,
    });
  } else if (op.ajustes.alertaSinMensajesH > 0 && g.ultimoPrivado != null) {
    // Solo cuentan las horas de día: de noche es normal que nadie escriba.
    const h = Math.floor(msDeDiaEntre(g.ultimoPrivado, op.ahora) / 3_600_000);
    if (h >= op.ajustes.alertaSinMensajesH) {
      out.push({
        tipo: 'whatsapp', nivel: 'media', titulo: `Sin chats privados en ${horasTxt(h)} de día`,
        detalle: 'El número global está conectado pero no recibe mensajes privados. Escríbele desde otro número para comprobar que el agente responde.',
        conjunto: null, ruta: RUTAS.whatsapp,
      });
    }
  }
  if (op.ajustes.alertaCaidasHora > 0 && g.caidasUltimaHora >= op.ajustes.alertaCaidasHora) {
    out.push({
      tipo: 'whatsapp', nivel: 'alta', titulo: `${g.caidasUltimaHora} caídas del WhatsApp global en la última hora`,
      detalle: 'Revisa que el teléfono de GoPase tenga internet y un solo dispositivo del servidor vinculado.',
      conjunto: null, ruta: RUTAS.whatsapp,
    });
  }
  const fallidos = op.entregas.sinEntregar + op.entregas.error;
  if (fallidos >= 5 && op.entregas.total > 0) {
    const pct = Math.round((fallidos / op.entregas.total) * 100);
    out.push({
      tipo: 'whatsapp', nivel: pct >= 30 ? 'alta' : 'media', titulo: `${fallidos} mensajes sin entregar hoy`,
      detalle: `${pct}% de los ${op.entregas.total} mensajes de hoy quedaron sin entregar o con error.`,
      conjunto: null, ruta: RUTAS.whatsapp,
    });
  }
  if (op.casosAbiertos > 0) {
    out.push({
      tipo: 'agente', nivel: op.casosAbiertos >= 5 ? 'alta' : 'media',
      titulo: `${op.casosAbiertos} ${op.casosAbiertos === 1 ? 'caso espera' : 'casos esperan'} respuesta`,
      detalle: 'El agente pasó estos chats a una persona y quedó en pausa en ellos.',
      conjunto: null, ruta: RUTAS.whatsapp,
    });
  }
  if (op.errores && op.errores.total > 0) {
    out.push({
      tipo: 'errores', nivel: op.errores.graves > 0 ? 'alta' : 'media',
      titulo: `${op.errores.total} ${op.errores.total === 1 ? 'error técnico' : 'errores técnicos'} sin resolver (24 h)`,
      detalle: op.errores.graves > 0 ? `${op.errores.graves} de nivel fatal.` : 'Revisa el detalle en la pestaña de errores.',
      conjunto: null, ruta: RUTAS.errores,
    });
  }
  for (const c of op.conjuntos) {
    const p = c.plan;
    if (p.estado === 'vencido' && p.diasParaVencimiento != null) {
      out.push({
        tipo: 'plan', nivel: 'alta', titulo: `${c.nombre}: plan vencido`,
        detalle: `Venció hace ${dias(Math.max(1, -p.diasParaVencimiento))} (${p.venceEl}). El conjunto está en solo lectura.`,
        conjunto: c.nombre, ruta: RUTAS.cobros,
      });
    } else if (p.fase === 'gracia') {
      out.push({
        tipo: 'plan', nivel: 'media', titulo: `${c.nombre}: pago del plan pendiente`,
        detalle: `Si no paga, se corta el acceso el ${p.venceEl}.`,
        conjunto: c.nombre, ruta: RUTAS.cobros,
      });
    }
    if (c.whatsapp === 'sin_vincular' || c.whatsapp === 'desconectado') {
      out.push({
        tipo: 'whatsapp', nivel: 'baja',
        titulo: `${c.nombre}: WhatsApp ${c.whatsapp === 'sin_vincular' ? 'sin vincular' : 'desconectado'}`,
        detalle: 'Los mensajes del conjunto salen por el número global mientras tanto (si el conjunto lo permite).',
        conjunto: c.nombre, ruta: RUTAS.conjunto(c.id || c.nombre),
      });
    }
  }
  const orden: Record<NivelAlerta, number> = { alta: 0, media: 1, baja: 2 };
  return out.sort((a, b) => orden[a.nivel] - orden[b.nivel]);
}

// ---------------------------------------------------------------------------
// Entregas
// ---------------------------------------------------------------------------

export interface ResumenEntregas {
  total: number;
  entregados: number;
  leidos: number;
  sinEntregar: number;
  error: number;
  /** Enviados sin confirmación todavía (dentro del plazo). */
  enviados: number;
}

export function resumenEntregas(entregas: Array<{ estado?: string }>): ResumenEntregas {
  const r: ResumenEntregas = { total: 0, entregados: 0, leidos: 0, sinEntregar: 0, error: 0, enviados: 0 };
  for (const e of entregas || []) {
    r.total++;
    const s = String(e?.estado || '');
    if (s === 'entregado') r.entregados++;
    else if (s === 'leido') r.leidos++;
    else if (s === 'sin_entregar') r.sinEntregar++;
    else if (s === 'error') r.error++;
    else r.enviados++;
  }
  return r;
}

/** Entrega para la consola: destinatario enmascarado, hora ISO. Más recientes primero, máx `max`. */
export function entregasPublicas(
  entregas: Array<{ id?: string; enviadoEn?: number; sesion?: string; conjunto?: string; to?: string; tipo?: string; estado?: string }>,
  max = 100,
) {
  return [...(entregas || [])]
    .sort((a, b) => (Number(b?.enviadoEn) || 0) - (Number(a?.enviadoEn) || 0))
    .slice(0, max)
    .map((e) => ({
      id: String(e?.id || ''),
      hora: Number(e?.enviadoEn) > 0 ? new Date(Number(e.enviadoEn)).toISOString() : '',
      sesion: String(e?.sesion || ''),
      conjunto: String(e?.conjunto || ''),
      para: enmascararTelefono(e?.to) || '…',
      tipo: String(e?.tipo || ''),
      estado: String(e?.estado || ''),
    }));
}

// ---------------------------------------------------------------------------
// Casos del agente
// ---------------------------------------------------------------------------

export type EstadoCaso = 'abierto' | 'respondido' | 'devuelto';

export interface CasoConsola {
  id: string;
  ts: string;
  chat: string;
  telefono4: string | null;
  usuario: string;
  conjunto: string;
  motivo: string;
  mensaje: string;
  estado: EstadoCaso;
  pausadoHasta: number | null;
}

/** Normaliza un registro de `agente/casos`. Sin `estado` = 'abierto'. `pausas` = agente/pausas. */
export function normalizarCaso(id: string, raw: any, pausas: Record<string, unknown> | null, ahora = Date.now()): CasoConsola {
  const e = String(raw?.estado || '');
  const estado: EstadoCaso = e === 'respondido' || e === 'devuelto' ? e : 'abierto';
  const chat = String(raw?.chat || '');
  const p = Number(pausas?.[chatKey(chat)] || 0);
  return {
    id: String(id),
    ts: String(raw?.ts || ''),
    chat: chatPublico(chat),
    telefono4: enmascararTelefono(raw?.telefono) || enmascararTelefono(telefonoDeChat(chat)),
    usuario: String(raw?.usuario || ''),
    conjunto: String(raw?.conjunto || ''),
    motivo: String(raw?.motivo || ''),
    mensaje: String(raw?.mensaje || ''),
    estado,
    pausadoHasta: p > ahora ? p : null,
  };
}

/** Lista de casos (más recientes primero), filtrada por estado. */
export function listarCasos(
  casos: Record<string, any> | null,
  pausas: Record<string, unknown> | null,
  filtro: 'abiertos' | 'todos' = 'abiertos',
  ahora = Date.now(),
): CasoConsola[] {
  const lista = Object.entries(casos || {})
    .filter(([, v]) => v && typeof v === 'object')
    .map(([id, v]) => normalizarCaso(id, v, pausas, ahora));
  lista.sort((a, b) => (b.ts > a.ts ? 1 : b.ts < a.ts ? -1 : b.id.localeCompare(a.id)));
  return filtro === 'todos' ? lista : lista.filter((c) => c.estado === 'abierto');
}

/** Valida el texto de una respuesta a un caso. */
export function validarRespuesta(texto: unknown): { ok: true; texto: string } | { ok: false; motivo: string } {
  const t = typeof texto === 'string' ? texto.trim() : '';
  if (!t) return { ok: false, motivo: 'Escribe la respuesta.' };
  if (t.length > 2000) return { ok: false, motivo: 'La respuesta no puede pasar de 2000 caracteres.' };
  return { ok: true, texto: t };
}

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

export interface AjustesConsola {
  /** Horas DE DÍA (7 a. m. a 9 p. m.) sin chats privados en el número global para avisar (0 = no avisar). */
  alertaSinMensajesH: number;
  /** Caídas del número global en una hora para avisar (0 = no avisar). */
  alertaCaidasHora: number;
  /** Pedir motivo al entrar como administrador de un conjunto. */
  pedirMotivo: boolean;
  /** Avisar al administrador del conjunto cuando el superadmin entra. */
  avisarAdmin: boolean;
  /** Minutos tras los que expira el modo administrador. */
  expiraModoAdminMin: number;
  /** El agente IA responde en el número global (false = solo «quiero mis accesos»). */
  agenteActivo: boolean;
  /** Avisar al superadmin por WhatsApp cuando el número global falla (caídas, sin chats). */
  alertasWhatsapp: boolean;
}

export const AJUSTES_DEFAULT: AjustesConsola = {
  alertaSinMensajesH: 3,
  alertaCaidasHora: 6,
  pedirMotivo: true,
  avisarAdmin: false,
  expiraModoAdminMin: 120,
  agenteActivo: true,
  alertasWhatsapp: true,
};

/** Ajustes de sí/no. */
const AJUSTES_BOOLEANOS = ['pedirMotivo', 'avisarAdmin', 'agenteActivo', 'alertasWhatsapp'] as const;

/** Rangos válidos de los ajustes numéricos (enteros). */
export const RANGOS_AJUSTES = {
  alertaSinMensajesH: [0, 168],
  alertaCaidasHora: [0, 60],
  expiraModoAdminMin: [5, 1440],
} as const;

const enteroEnRango = (v: unknown, [min, max]: readonly [number, number]) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Ajustes guardados (o nada) con los valores por defecto donde falten o no sean válidos. */
export function normalizarAjustes(raw: any): AjustesConsola {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out: AjustesConsola = { ...AJUSTES_DEFAULT };
  for (const k of Object.keys(RANGOS_AJUSTES) as Array<keyof typeof RANGOS_AJUSTES>) {
    if (enteroEnRango(r[k], RANGOS_AJUSTES[k])) out[k] = r[k];
  }
  for (const k of AJUSTES_BOOLEANOS) if (typeof r[k] === 'boolean') out[k] = r[k];
  return out;
}

/**
 * Valida un PUT de ajustes (parcial: solo se cambian los campos enviados) y lo
 * combina con los actuales. Rechaza tipos o rangos inválidos y campos desconocidos.
 */
export function validarAjustes(body: any, actuales: AjustesConsola): { ok: true; ajustes: AjustesConsola } | { ok: false; motivo: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, motivo: 'Cuerpo inválido.' };
  const conocidos = new Set(Object.keys(AJUSTES_DEFAULT));
  const extra = Object.keys(body).filter((k) => !conocidos.has(k));
  if (extra.length) return { ok: false, motivo: `Campo desconocido: ${extra.join(', ')}.` };
  const out: AjustesConsola = { ...actuales };
  for (const k of Object.keys(RANGOS_AJUSTES) as Array<keyof typeof RANGOS_AJUSTES>) {
    if (body[k] === undefined) continue;
    const [min, max] = RANGOS_AJUSTES[k];
    if (!enteroEnRango(body[k], RANGOS_AJUSTES[k])) return { ok: false, motivo: `${k} debe ser un entero entre ${min} y ${max}.` };
    out[k] = body[k];
  }
  for (const k of AJUSTES_BOOLEANOS) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'boolean') return { ok: false, motivo: `${k} debe ser true o false.` };
    out[k] = body[k];
  }
  return { ok: true, ajustes: out };
}

/**
 * Umbrales de la revisión de salud del agente: los de la consola si están
 * guardados y son válidos; si no, los de entorno (`envH`, `envCaidas`).
 */
export function umbralesSalud(raw: any, envH: number, envCaidas: number): { sinMensajesH: number; caidasHora: number } {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    sinMensajesH: enteroEnRango(r.alertaSinMensajesH, RANGOS_AJUSTES.alertaSinMensajesH) ? r.alertaSinMensajesH : envH,
    caidasHora: enteroEnRango(r.alertaCaidasHora, RANGOS_AJUSTES.alertaCaidasHora) ? r.alertaCaidasHora : envCaidas,
  };
}

// ---------------------------------------------------------------------------
// Ingresos como administrador
// ---------------------------------------------------------------------------

/** Busca un conjunto por id o nombre (sin distinguir mayúsculas). */
export function buscarConjunto<T = any>(conjuntos: T[], q: unknown): T | null {
  const t = norm(q);
  if (!t) return null;
  return (conjuntos || []).find((c: any) => norm(c?.id) === t || norm(c?.nombre) === t) || null;
}

/** Valida el motivo de un ingreso. Con `pedirMotivo`, es obligatorio. Máx 300 caracteres. */
export function validarIngreso(body: any, pedirMotivo: boolean): { ok: true; conjunto: string; motivo: string } | { ok: false; motivo: string } {
  const conjunto = typeof body?.conjunto === 'string' ? body.conjunto.trim() : '';
  if (!conjunto) return { ok: false, motivo: 'Falta el conjunto.' };
  const motivo = typeof body?.motivo === 'string' ? body.motivo.trim() : '';
  if (body?.motivo !== undefined && body?.motivo !== null && typeof body.motivo !== 'string') return { ok: false, motivo: 'El motivo debe ser texto.' };
  if (pedirMotivo && !motivo) return { ok: false, motivo: 'Escribe el motivo del ingreso.' };
  if (motivo.length > 300) return { ok: false, motivo: 'El motivo no puede pasar de 300 caracteres.' };
  return { ok: true, conjunto, motivo };
}

/** ¿Sigue activo un ingreso? Sin `salioEn` y dentro de los minutos de expiración. */
export function ingresoActivo(ing: { ts?: string; salioEn?: string | null }, expiraMin: number, ahora = Date.now()): boolean {
  if (ing?.salioEn) return false;
  const t = Date.parse(String(ing?.ts || ''));
  return Number.isFinite(t) && ahora - t < expiraMin * 60_000;
}

// ---------------------------------------------------------------------------
// Bandeja de chats del WhatsApp global
// ---------------------------------------------------------------------------

export interface ChatConsola {
  id: string;
  nombre: string;
  telefono4: string | null;
  usuario: string;
  conjunto: string;
  rol: string;
  ultimoTs: number;
  ultimo: string;
  ultimoAutor: AutorBandeja;
  atiende: Atiende;
  pausadoHasta: number | null;
  /** Casos abiertos del chat (pasados a una persona y sin responder). */
  casosAbiertos: number;
}

/** Claves de chat con casos abiertos y cuántos tiene cada uno. */
export function casosAbiertosPorChat(casos: Record<string, any> | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const v of Object.values(casos || {})) {
    if (!v || typeof v !== 'object') continue;
    const e = String((v as any).estado || '');
    if (e === 'respondido' || e === 'devuelto') continue;
    const ck = chatKey((v as any).chat);
    if (ck) out.set(ck, (out.get(ck) || 0) + 1);
  }
  return out;
}

/** Estado de un chat de la bandeja (resumen + quién atiende). */
export function chatConsola(
  id: string,
  meta: any,
  ctx: { usuarios: any[]; pausas: Record<string, unknown> | null; abiertos: Map<string, number>; agenteActivo: boolean; ahora?: number },
): ChatConsola {
  const ahora = ctx.ahora ?? Date.now();
  const m = meta && typeof meta === 'object' ? meta : {};
  const telefono = String(m.telefono || '') || telefonoDeChat(m.jid);
  const u: any = usuarioPorTelefono(ctx.usuarios || [], telefono);
  const pausa = Number(ctx.pausas?.[id] || 0);
  const casos = ctx.abiertos.get(id) || 0;
  return {
    id,
    nombre: String(u?.nombre || m.nombre || '').trim() || 'Sin nombre',
    telefono4: enmascararTelefono(telefono),
    usuario: String(u?.usuario || ''),
    conjunto: String(u?.conjunto || ''),
    rol: String(u?._rol || ''),
    ultimoTs: Number(m.ultimoTs) || 0,
    ultimo: String(m.ultimo || ''),
    ultimoAutor: (['u', 'a', 'h', 's'].includes(m.ultimoAutor) ? m.ultimoAutor : 'u') as AutorBandeja,
    atiende: quienAtiende({ registrado: !!u && u._rol !== 'superadmin', casoAbierto: casos > 0, pausaHasta: pausa, agenteActivo: ctx.agenteActivo, ahora }),
    pausadoHasta: pausa > ahora ? pausa : null,
    casosAbiertos: casos,
  };
}

/** Lista de chats, el de actividad más reciente primero. */
export function listarChats(
  metas: Record<string, any> | null,
  ctx: { usuarios: any[]; pausas: Record<string, unknown> | null; abiertos: Map<string, number>; agenteActivo: boolean; ahora?: number },
  max = MAX_CHATS_LISTA,
): ChatConsola[] {
  return Object.entries(metas || {})
    .filter(([, v]) => v && typeof v === 'object')
    .map(([id, v]) => chatConsola(id, v, ctx))
    .sort((a, b) => b.ultimoTs - a.ultimoTs)
    .slice(0, max);
}

/** Clave de chat válida para RTDB (la que devuelve la lista). */
export function claveChatValida(id: unknown): boolean {
  return /^[^.#$/\[\]]{3,128}$/.test(String(id ?? ''));
}
