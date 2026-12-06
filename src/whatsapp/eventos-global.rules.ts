/**
 * Registro de conexión del WhatsApp global (sesión `__default__`) para la
 * consola del superadmin: cuándo se conectó, se cayó, pidió QR o lo
 * desvincularon. Reglas puras (sin Baileys ni RTDB) para poder probarlas.
 */

export type TipoEventoGlobal =
  | 'conectado'
  | 'caida'
  | 'rechazo_version'
  | 'cerrada_por_whatsapp'
  | 'esperando_qr'
  | 'desvinculado'
  | 'reiniciado';

export interface EventoGlobal {
  ts: number;
  tipo: TipoEventoGlobal;
  /** Texto corto para la consola (sin teléfonos). */
  detalle?: string;
  /** Veces seguidas que pasó lo mismo (se agrupan las caídas repetidas). */
  veces?: number;
}

/** Máximo de eventos que se guardan. */
export const MAX_EVENTOS_GLOBAL = 50;
/** Dos eventos iguales seguidos dentro de esta ventana se cuentan como uno. */
export const AGRUPAR_EVENTOS_MS = 15 * 60_000;

/** Tipo de evento para un cierre de conexión según el código de Baileys. */
export function tipoCierre(statusCode: number | undefined | null): TipoEventoGlobal {
  if (statusCode === 405) return 'rechazo_version';
  if (statusCode === 401 || statusCode === 403) return 'cerrada_por_whatsapp';
  return 'caida';
}

/** Texto por defecto de cada tipo (lo que ve el superadmin). */
export function textoEvento(tipo: TipoEventoGlobal, statusCode?: number | null): string {
  switch (tipo) {
    case 'conectado':
      return 'Conectado';
    case 'rechazo_version':
      return 'WhatsApp rechazó la versión (405)';
    case 'cerrada_por_whatsapp':
      return statusCode === 403 ? 'WhatsApp restringió el número (403)' : 'WhatsApp cerró la sesión (401)';
    case 'esperando_qr':
      return 'Esperando que se escanee el QR';
    case 'desvinculado':
      return 'Desvinculado desde GoPase';
    case 'reiniciado':
      return 'Conexión reiniciada desde GoPase';
    default:
      return statusCode ? `Se cayó la conexión (${statusCode})` : 'Se cayó la conexión';
  }
}

/**
 * Agrega un evento al registro (más reciente primero). Si el último evento es
 * del mismo tipo y pasó hace poco, solo suma `veces` y actualiza la hora: así
 * 27 reintentos fallidos quedan en una línea y no tapan lo importante.
 */
export function agregarEvento(lista: EventoGlobal[], ev: EventoGlobal, max = MAX_EVENTOS_GLOBAL): EventoGlobal[] {
  const prev = lista[0];
  if (prev && prev.tipo === ev.tipo && ev.tipo !== 'conectado' && ev.ts - prev.ts <= AGRUPAR_EVENTOS_MS) {
    return [{ ...prev, ts: ev.ts, detalle: ev.detalle || prev.detalle, veces: (prev.veces || 1) + 1 }, ...lista.slice(1)];
  }
  return [{ ...ev, veces: 1 }, ...lista].slice(0, max);
}

/** Lee el registro guardado en RTDB (lista u objeto) y lo deja ordenado y válido. */
export function normalizarEventos(raw: unknown): EventoGlobal[] {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw as object) : [];
  const tipos = new Set<TipoEventoGlobal>(['conectado', 'caida', 'rechazo_version', 'cerrada_por_whatsapp', 'esperando_qr', 'desvinculado', 'reiniciado']);
  return (arr as any[])
    .filter((e) => e && Number.isFinite(Number(e.ts)) && tipos.has(e.tipo))
    .map((e) => ({
      ts: Number(e.ts),
      tipo: e.tipo as TipoEventoGlobal,
      ...(e.detalle ? { detalle: String(e.detalle).slice(0, 160) } : {}),
      veces: Math.max(1, Number(e.veces) || 1),
    }))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_EVENTOS_GLOBAL);
}
