/**
 * Inicio del cobro de administración de un usuario cuando NO tiene fecha de
 * ingreso registrada (regla de negocio del 2026-12-02, ver
 * docs/reglas-de-pago.md §3).
 *
 * Si el usuario empezó a pagar en un mes (p. ej. enero), lleva al menos 2 meses
 * seguidos pagados y antes de ese mes no tiene ningún pago, se entiende que
 * ingresó en ese mes: los meses anteriores NO son exigibles (no van a mora).
 *
 * - Solo cuentan pagos CONFIRMADOS del fondo de Administración (un recaudo
 *   extra no marca el inicio; un comprobante por confirmar o rechazado tampoco).
 * - Si el usuario tiene fecha de ingreso, manda la fecha de ingreso: esta regla
 *   no se aplica (lo decide quien llama).
 *
 * Funciones puras (sin Firebase) para poder probarlas.
 */

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const FONDO_ADMIN = 'administración';

export interface PagoInicio {
  concepto?: string;
  estado?: string;
  tipoRecaudo?: string;
}

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

/** ¿El pago es del fondo de Administración? (sin fondo = Administración, como en el resto del sistema). */
export function esDeAdministracion(p: PagoInicio): boolean {
  const f = String(p?.tipoRecaudo ?? '').trim().toLowerCase();
  return !f || sinTildes(f) === sinTildes(FONDO_ADMIN);
}

/**
 * Meses (índice año*12 + mes) con pago confirmado de administración. El mes y el
 * año salen del concepto ("Enero 2026", "Enero, Febrero 2026"), igual que en
 * la cobertura de pagos.
 */
export function mesesConfirmadosAdmin(pagos: PagoInicio[]): Set<number> {
  const out = new Set<number>();
  for (const p of pagos || []) {
    if (String(p?.estado || '').trim().toLowerCase() !== 'confirmado') continue;
    if (!esDeAdministracion(p)) continue;
    const c = String(p.concepto || '').toLowerCase();
    const anios = Array.from(new Set((c.match(/\b20\d{2}\b/g) || []).map(Number)));
    const meses = MESES.map((m, i) => (c.includes(m) ? i : -1)).filter((i) => i >= 0);
    for (const a of anios) for (const m of meses) out.add(a * 12 + m);
  }
  return out;
}

/**
 * Primer mes pagado (índice año*12 + mes) si el usuario lleva al menos 2 meses
 * seguidos pagados desde ahí en adelante; si no, null (se mantiene la regla
 * anterior). Antes de ese mes no hay pagos por definición: es el primero.
 */
export function inicioPorPagos(mesesPagados: Set<number>): number | null {
  if (!mesesPagados || mesesPagados.size < 2) return null;
  const orden = Array.from(mesesPagados).sort((a, b) => a - b);
  const haySeguidos = orden.some((m, i) => i > 0 && m === orden[i - 1] + 1);
  return haySeguidos ? orden[0] : null;
}
