/**
 * Reglas puras del módulo de soporte (sin Firebase), para poder probarlas.
 *
 * Un caso lo abre el administrador de un conjunto y lo atiende el equipo de
 * soporte de GoPase (superAdmin). Estados:
 *
 *   abierto   -> el admin lo envió; nadie lo ha tomado.
 *   revision  -> soporte lo está trabajando.
 *   espera    -> soporte pidió información al admin ("Esperando tu respuesta").
 *   resuelto  -> soporte propone la solución; el admin la confirma o reabre.
 *   cerrado   -> confirmado por el admin o vencido el plazo (5 días).
 */

export const ESTADOS = ['abierto', 'revision', 'espera', 'resuelto', 'cerrado'] as const;
export type EstadoCaso = (typeof ESTADOS)[number];

export const TIPOS = ['error', 'duda', 'solicitud'] as const;
export type TipoCaso = (typeof TIPOS)[number];

export const PRIORIDADES = ['normal', 'alta', 'urgente'] as const;
export type PrioridadCaso = (typeof PRIORIDADES)[number];

/** Horas para la primera respuesta de soporte, por prioridad. */
export const SLA_HORAS: Record<PrioridadCaso, number> = { urgente: 2, alta: 8, normal: 24 };

/** Días sin respuesta del admin (espera) o sin confirmar (resuelto) antes de cerrar solo. */
export const DIAS_CIERRE_AUTO = 5;

export const LIMITES = {
  asunto: 120,
  descripcion: 4000,
  mensaje: 4000,
  /** Archivos de evidencia por caso. */
  evidencias: 15,
  /** Tamaño máximo de un archivo de evidencia (bytes del archivo, no del base64). */
  bytesArchivo: 8 * 1024 * 1024,
};

export const ETIQUETA_ESTADO: Record<EstadoCaso, string> = {
  abierto: 'Abierto',
  revision: 'En revisión',
  espera: 'Esperando respuesta del administrador',
  resuelto: 'Resuelto',
  cerrado: 'Cerrado',
};

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

export function normEstado(v: unknown): EstadoCaso {
  const s = norm(v);
  return (ESTADOS as readonly string[]).includes(s) ? (s as EstadoCaso) : 'abierto';
}

export function normTipo(v: unknown): TipoCaso {
  const s = norm(v);
  return (TIPOS as readonly string[]).includes(s) ? (s as TipoCaso) : 'error';
}

export function normPrioridad(v: unknown): PrioridadCaso {
  const s = norm(v);
  return (PRIORIDADES as readonly string[]).includes(s) ? (s as PrioridadCaso) : 'normal';
}

/** Número visible del caso: 142 -> "SOP-0142". */
export function codigoCaso(n: number): string {
  return `SOP-${String(Math.max(0, Math.floor(n))).padStart(4, '0')}`;
}

/** Fecha límite (ISO) de la primera respuesta de soporte. */
export function venceRespuesta(creadoEnIso: string, prioridad: PrioridadCaso): string {
  const base = Date.parse(creadoEnIso);
  const t = Number.isFinite(base) ? base : Date.now();
  return new Date(t + SLA_HORAS[prioridad] * 3600_000).toISOString();
}

export const esActivo = (e: EstadoCaso) => e !== 'cerrado';

/** Valida los datos de un caso nuevo. Devuelve el mensaje de error o null. */
export function validarNuevo(dto: { asunto?: unknown; descripcion?: unknown }): string | null {
  const asunto = String(dto?.asunto ?? '').trim();
  const descripcion = String(dto?.descripcion ?? '').trim();
  if (!asunto) return 'Escribe el asunto del caso.';
  if (asunto.length > LIMITES.asunto) return `El asunto puede tener hasta ${LIMITES.asunto} caracteres.`;
  if (!descripcion) return 'Cuéntanos qué pasó.';
  if (descripcion.length > LIMITES.descripcion) return `La descripción puede tener hasta ${LIMITES.descripcion} caracteres.`;
  return null;
}

/**
 * Estado del caso después de un mensaje.
 *  - Mensaje del admin: en espera -> revisión; resuelto -> revisión (lo reabre).
 *  - Respuesta de soporte (no interna): abierto -> revisión; con acción
 *    'pedir_info' -> espera; con 'resolver' -> resuelto.
 *  - Nota interna: no cambia el estado.
 * Un caso cerrado no admite mensajes (lo valida `puedeEscribir`).
 */
export function estadoTrasMensaje(
  actual: EstadoCaso,
  quien: 'admin' | 'soporte',
  opts: { interno?: boolean; accion?: 'pedir_info' | 'resolver' | null } = {},
): EstadoCaso {
  if (actual === 'cerrado') return actual;
  if (quien === 'admin') return actual === 'espera' || actual === 'resuelto' ? 'revision' : actual;
  if (opts.interno) return actual;
  if (opts.accion === 'pedir_info') return 'espera';
  if (opts.accion === 'resolver') return 'resuelto';
  return actual === 'abierto' ? 'revision' : actual;
}

export function puedeEscribir(estado: EstadoCaso): { ok: true } | { ok: false; message: string } {
  return estado === 'cerrado' ? { ok: false, message: 'El caso está cerrado. Abre uno nuevo si el problema sigue.' } : { ok: true };
}

/**
 * Acciones del admin sobre un caso resuelto: confirmar (cerrar) o reabrir.
 */
export function accionAdmin(
  actual: EstadoCaso,
  accion: 'confirmar' | 'reabrir',
): { ok: true; estado: EstadoCaso } | { ok: false; message: string } {
  if (accion === 'confirmar') {
    if (actual !== 'resuelto') return { ok: false, message: 'Solo puedes confirmar un caso resuelto.' };
    return { ok: true, estado: 'cerrado' };
  }
  if (actual !== 'resuelto' && actual !== 'cerrado') return { ok: false, message: 'El caso sigue abierto.' };
  return { ok: true, estado: 'revision' };
}

/**
 * ¿Se cierra solo? Resuelto sin confirmar o esperando al admin por más de
 * DIAS_CIERRE_AUTO días.
 */
export function debeCerrarse(caso: { estado?: unknown; resueltoEn?: string | null; esperaDesde?: string | null }, ahoraMs: number): boolean {
  const e = normEstado(caso?.estado);
  const desde = e === 'resuelto' ? caso?.resueltoEn : e === 'espera' ? caso?.esperaDesde : null;
  if (!desde) return false;
  const t = Date.parse(String(desde));
  return Number.isFinite(t) && ahoraMs - t > DIAS_CIERRE_AUTO * 86_400_000;
}

/** Campos de fechas que cambian al pasar a un estado. */
export function marcasDeEstado(nuevo: EstadoCaso, ahoraIso: string): Record<string, string | null> {
  return {
    esperaDesde: nuevo === 'espera' ? ahoraIso : null,
    resueltoEn: nuevo === 'resuelto' ? ahoraIso : null,
    cerradoEn: nuevo === 'cerrado' ? ahoraIso : null,
  };
}

/** Texto del historial para un cambio de estado. */
export function textoCambioEstado(nuevo: EstadoCaso, por: string): string {
  switch (nuevo) {
    case 'revision':
      return `${por} pasó el caso a En revisión`;
    case 'espera':
      return `${por} pidió información al administrador`;
    case 'resuelto':
      return `${por} marcó el caso como resuelto`;
    case 'cerrado':
      return `${por} cerró el caso`;
    default:
      return `${por} reabrió el caso`;
  }
}

/** Tamaño aproximado en bytes de un archivo dado en base64 (puro o data URL). */
export function bytesDeBase64(b64: string): number {
  const limpio = String(b64 || '').includes(',') ? String(b64).split(',').pop()! : String(b64 || '');
  const sinRelleno = limpio.replace(/\s/g, '').replace(/=+$/, '');
  return Math.floor((sinRelleno.length * 3) / 4);
}

/** Tipo de archivo de evidencia aceptado, según su nombre o MIME. */
export function tipoEvidencia(nombre: string, mime?: string): 'imagen' | 'pdf' | null {
  const m = norm(mime);
  const n = norm(nombre);
  if (m.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic)$/.test(n)) return 'imagen';
  if (m === 'application/pdf' || /\.pdf$/.test(n)) return 'pdf';
  return null;
}

/**
 * Lo que ve el administrador del conjunto: sin notas internas de soporte ni
 * datos de gestión interna.
 */
export function vistaAdmin<T extends { mensajes?: any[] }>(caso: T): T {
  const mensajes = (caso.mensajes || []).filter((m: any) => m?.interno !== true);
  const { noLeidosSoporte, ...resto } = caso as any;
  return { ...resto, mensajes } as T;
}
