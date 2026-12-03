/**
 * Cajas y traslados entre cajas: reglas puras (sin Firebase) para poder probarlas.
 *
 * - Un TIPO DE RECAUDO (fondo) dice por qué entra el dinero; la CAJA dice dónde
 *   queda. Los fondos con `cajaPropia` tienen saldo propio; todos los demás
 *   (incluido Administración) viven en la CAJA GENERAL.
 * - Un TRASLADO mueve dinero de una caja a otra. Es un movimiento interno: no
 *   es ingreso ni gasto, solo cambia el saldo de cada caja (el total no cambia).
 * - Se guarda como un reporte `tipo: 'Traslado'` con `fondo` = caja de origen y
 *   `fondoDestino` = caja de destino (por nombre de fondo; la caja general se
 *   guarda como "Administración"). Monto en `ubicacion` (dato_8), igual que los gastos.
 */

export const TIPO_TRASLADO = 'Traslado';
/** Clave interna de la caja general (fondos sin caja propia). */
export const CAJA_GENERAL = 'general';

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** Monto de un reporte (gastos, ingresos, ajustes y traslados lo guardan en ubicacion/dato_8). */
export function montoDe(r: any): number {
  return parseFloat(String(r?.ubicacion ?? r?.dato_8 ?? 0)) || 0;
}

/**
 * Caja a la que pertenece un fondo: su nombre normalizado si es caja propia,
 * o CAJA_GENERAL en cualquier otro caso (Administración, fondos sin caja propia,
 * vacío).
 */
export function cajaDeFondo(fondo: unknown, cajasPropias: Set<string>): string {
  const n = norm(fondo);
  return n && cajasPropias.has(n) ? n : CAJA_GENERAL;
}

export function esTraslado(r: any): boolean {
  return String(r?.tipo ?? r?.dato_7 ?? '') === TIPO_TRASLADO;
}

/**
 * Efecto de un traslado sobre los saldos: { caja: delta }. Si origen y destino
 * caen en la misma caja (p. ej. dos fondos de la caja general) no cambia nada.
 */
export function deltasTraslado(r: any, cajasPropias: Set<string>): Record<string, number> {
  const monto = montoDe(r);
  const desde = cajaDeFondo(r?.fondo ?? r?.dato_10, cajasPropias);
  const hacia = cajaDeFondo(r?.fondoDestino, cajasPropias);
  if (!monto || desde === hacia) return {};
  return { [desde]: -monto, [hacia]: monto };
}

/** Suma el efecto de varios traslados sobre una caja. */
export function netoTrasladosCaja(traslados: any[], caja: string, cajasPropias: Set<string>): number {
  return traslados.reduce((s, r) => s + (deltasTraslado(r, cajasPropias)[caja] || 0), 0);
}

export interface TrasladoInput {
  desde: string;
  hacia: string;
  monto: number;
  motivo: string;
  soporte?: string;
  /** Saldo disponible hoy en la caja de origen. */
  saldoOrigen: number;
  /** La caja de origen es de uso restringido (pide soporte). */
  origenRestringido: boolean;
  /** Préstamo: debe traer fecha de devolución. */
  prestamo?: boolean;
  fechaDevolucion?: string;
}

/** Valida un traslado. Devuelve el mensaje de error o null si está bien. */
export function validarTraslado(t: TrasladoInput): string | null {
  if (!String(t.desde || '').trim() || !String(t.hacia || '').trim()) return 'Elige la caja de origen y la de destino.';
  if (norm(t.desde) === norm(t.hacia)) return 'El origen y el destino deben ser cajas distintas.';
  const monto = Number(t.monto);
  if (!isFinite(monto) || monto <= 0) return 'Escribe un monto mayor que 0.';
  if (!String(t.motivo || '').trim()) return 'Escribe el motivo del traslado.';
  if (monto > (Number(t.saldoOrigen) || 0)) return 'La caja de origen no tiene saldo suficiente para este traslado.';
  if (t.origenRestringido && !String(t.soporte || '').trim()) {
    return 'Esta caja es de uso restringido: adjunta el acta que aprueba el traslado.';
  }
  if (t.prestamo && !/^\d{4}-\d{2}-\d{2}$/.test(String(t.fechaDevolucion || ''))) {
    return 'Indica hasta cuándo se debe devolver el préstamo.';
  }
  return null;
}

/** Préstamos entre cajas que aún no se han devuelto (más antiguos primero). */
export function prestamosPendientes(reportes: any[]): any[] {
  return reportes
    .filter((r) => esTraslado(r) && r?.prestamo === true && r?.devuelto !== true)
    .sort((a, b) => String(a?.fecha ?? '').localeCompare(String(b?.fecha ?? '')));
}

/** Traslado de reverso que devuelve un préstamo (invierte origen y destino). */
export function reversoDePrestamo(r: any, hoy: string, usuario: string): Record<string, any> {
  return {
    titulo: `Devolución de préstamo a ${r?.fondo ?? ''}`.trim(),
    fecha: hoy,
    usuario,
    descripcion: `Devolución del préstamo del ${r?.fecha ?? ''}: ${r?.descripcion ?? ''}`.trim(),
    conjunto: r?.conjunto ?? '',
    tipo: TIPO_TRASLADO,
    ubicacion: String(montoDe(r)),
    estado: 'Registrado',
    fondo: r?.fondoDestino ?? '',
    fondoDestino: r?.fondo ?? '',
    prestamo: false,
    devuelveA: String(r?.id ?? ''),
    entreCuentas: r?.entreCuentas === true,
  };
}
