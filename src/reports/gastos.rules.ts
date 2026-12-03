/**
 * Gastos e ingresos: categorías y lectura de facturas con IA.
 * Funciones puras (sin Firebase ni Gemini) para poder probarlas.
 */

/** Categorías de gasto por defecto (el frontend muestra estas como chips). */
export const CATEGORIAS_GASTO = ['Vigilancia', 'Aseo', 'Servicios públicos', 'Mantenimiento', 'Jardinería', 'Papelería', 'Otro'];

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** Categoría válida más parecida; '' si no hay ninguna (gastos viejos) y 'Otro' si no coincide. */
export function normalizarCategoria(raw: unknown): string {
  const t = sinTildes(String(raw ?? ''));
  if (!t) return '';
  const exacta = CATEGORIAS_GASTO.find((c) => sinTildes(c) === t);
  if (exacta) return exacta;
  const pistas: Array<[RegExp, string]> = [
    [/vigilan|porter|seguridad|celador/, 'Vigilancia'],
    [/aseo|limpieza|basura|residuo/, 'Aseo'],
    [/manten|repar|arreglo|plomer|electric|pintur|bomba/, 'Mantenimiento'],
    [/energ|luz|agua|acueducto|gas|internet|servicio/, 'Servicios públicos'],
    [/jardin|poda|cesped|grama/, 'Jardinería'],
    [/papel|impres|fotocop|utiles/, 'Papelería'],
  ];
  const p = pistas.find(([re]) => re.test(t));
  return p ? p[1] : 'Otro';
}

/** Instrucción para la IA: qué extraer de una factura o recibo colombiano. */
export function promptFactura(hoy: string): string {
  return (
    `Fecha de hoy: ${hoy} (Colombia). Esta imagen o PDF es una factura, recibo o cuenta de cobro de un gasto de un conjunto residencial. ` +
    'Extrae los datos y responde SOLO JSON exacto, sin markdown: ' +
    '{"esFactura": true/false, "monto": numero_entero_en_pesos, "proveedor": "texto", "fecha": "YYYY-MM-DD", "descripcion": "texto corto", "categoria": "texto"}. ' +
    'monto: el TOTAL a pagar. En Colombia el punto separa miles y la coma decimales ("60.000,00"=60000, "$1.200.000"=1200000). 0 si no se ve. ' +
    'proveedor: nombre o razón social de quien cobra. "" si no se ve. ' +
    'fecha: fecha de la factura o del pago. "" si no se ve. ' +
    'descripcion: qué se pagó, en máximo 6 palabras (ej. "Arreglo bomba de agua"). ' +
    `categoria: una de ${CATEGORIAS_GASTO.map((c) => `"${c}"`).join(', ')}. ` +
    'esFactura: false si la imagen no es una factura, recibo o comprobante de pago.'
  );
}

export interface FacturaLeida {
  esFactura: boolean;
  monto: number;
  proveedor: string;
  fecha: string;
  descripcion: string;
  categoria: string;
}

/** Limpia la respuesta JSON de la IA: montos enteros, fecha ISO válida, textos cortos, categoría conocida. */
export function leerRespuestaFactura(j: any): FacturaLeida | null {
  if (!j || typeof j !== 'object') return null;
  const texto = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const montoRaw = typeof j.monto === 'number' ? j.monto : Number(String(j.monto ?? '').replace(/[^\d]/g, ''));
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(j.fecha ?? '')) && !isNaN(Date.parse(String(j.fecha))) ? String(j.fecha) : '';
  return {
    esFactura: j.esFactura !== false,
    monto: Math.max(0, Math.round(Number(montoRaw) || 0)),
    proveedor: texto(j.proveedor, 80),
    fecha,
    descripcion: texto(j.descripcion, 80),
    categoria: normalizarCategoria(j.categoria) || 'Otro',
  };
}
