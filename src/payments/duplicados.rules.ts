/**
 * Pagos duplicados: dos pagos son del mismo grupo solo si son del mismo usuario,
 * del mismo mes y año (del concepto) y del MISMO tipo de recaudo. Administración
 * y un recaudo extra del mismo mes no son un duplicado.
 */

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

const sinTildes = (s: string) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Tipo de recaudo normalizado (sin tipo = Administración, como en el resto del backend). */
export function fondoDePago(p: { tipoRecaudo?: string }): string {
  return String(p?.tipoRecaudo || '').trim() || 'Administración';
}

/** Clave del grupo y sus partes (mes y año como texto; '(sin mes)' / '?' si faltan). */
export function claveDuplicado(p: { usuario?: string; concepto?: string; tipoRecaudo?: string }): {
  key: string; usuario: string; mes: string; anio: string; fondo: string;
} {
  const concepto = String(p?.concepto || '').toLowerCase();
  const anio = (concepto.match(/\b(20\d{2})\b/) || [])[1] || '?';
  const mesIdx = MESES.findIndex((m) => concepto.includes(m.toLowerCase()));
  const mes = mesIdx >= 0 ? MESES[mesIdx] : '(sin mes)';
  const fondo = fondoDePago(p);
  const usuario = String(p?.usuario || '');
  return { key: `${usuario}||${mes}||${anio}||${sinTildes(fondo).toLowerCase()}`, usuario, mes, anio, fondo };
}
