/**
 * Mover un pago a otro mes (corregir un pago registrado en el mes equivocado).
 *
 * El mes y el año de un pago viven en el texto de su concepto
 * ("Administración Enero 2026", "Recaudo extra Diciembre 2027"). Mover el pago
 * reescribe solo esas dos partes del concepto y deja el resto igual.
 */

export const MESES_MOVER = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

const sinTildes = (s: string) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const RE_MES = new RegExp(`\\b(${MESES_MOVER.join('|')})\\b`, 'i');
const RE_ANIO = /\b(20\d{2})\b/;

/** Mes (0-11) y año del concepto, o null si le falta alguno. */
export function mesAnioDeConcepto(concepto: string): { mes: number; anio: number } | null {
  const c = sinTildes(concepto);
  const m = c.match(RE_MES);
  const a = c.match(RE_ANIO);
  if (!m || !a) return null;
  const mes = MESES_MOVER.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
  return mes >= 0 ? { mes, anio: Number(a[1]) } : null;
}

/** Concepto con el mes y el año cambiados; null si el concepto no tiene mes o año. */
export function moverConcepto(concepto: string, mes: number, anio: number): string | null {
  const original = String(concepto ?? '');
  if (!mesAnioDeConcepto(original) || !Number.isInteger(mes) || mes < 0 || mes > 11) return null;
  const c = sinTildes(original);
  const m = c.match(RE_MES)!;
  // Quitar tildes de letras precompuestas (texto NFC) no cambia las posiciones:
  // se ubica el mes en el texto sin tildes y se reemplaza en el original.
  const antes = original.slice(0, m.index!);
  const despues = original.slice(m.index! + m[1].length);
  return `${antes}${MESES_MOVER[mes]}${despues}`.replace(RE_ANIO, String(anio));
}

export const etiquetaMes = (x: { mes: number; anio: number }) => `${MESES_MOVER[x.mes]} ${x.anio}`;

const fondoDe = (p: { tipoRecaudo?: string }) => sinTildes(String(p?.tipoRecaudo || 'Administración')).trim().toLowerCase();

/**
 * ¿Otro pago (no rechazado) del mismo usuario y tipo de recaudo ya ocupa ese mes?
 * Devuelve el pago que lo ocupa, o null.
 */
export function pagoQueOcupa<P extends { id?: string; usuario?: string; concepto?: string; estado?: string; tipoRecaudo?: string }>(
  pagos: P[],
  pago: P,
  mes: number,
  anio: number,
): P | null {
  const fondo = fondoDe(pago);
  for (const p of pagos) {
    if (!p || p.id === pago.id || p.usuario !== pago.usuario) continue;
    if (fondoDe(p) !== fondo) continue;
    if (String(p.estado || '').toLowerCase() === 'rechazado') continue;
    const ma = mesAnioDeConcepto(String(p.concepto || ''));
    if (ma && ma.mes === mes && ma.anio === anio) return p;
  }
  return null;
}

export interface MovimientoHistorial {
  ts: string;
  accion: 'mover';
  desde: string;
  hacia: string;
  por: string;
  rol: string;
}

/** Valida el cuerpo de la petición: mes 0-11 y año razonable. */
export function validarDestino(body: any): { ok: true; mes: number; anio: number } | { ok: false; message: string } {
  const mes = Number(body?.mes);
  const anio = Number(body?.anio);
  if (!Number.isInteger(mes) || mes < 0 || mes > 11) return { ok: false, message: 'Mes inválido.' };
  if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) return { ok: false, message: 'Año inválido.' };
  return { ok: true, mes, anio };
}
