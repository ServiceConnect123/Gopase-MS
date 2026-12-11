/**
 * Documento del acuerdo de pago: texto base de las cláusulas (editable por la
 * administración en la marca del conjunto) y utilidades puras.
 *
 * El texto se escribe como párrafos separados por una línea en blanco; cada
 * párrafo empieza con su título terminado en punto: «Plazo de gracia. Cada…».
 * Variables: {diasGracia}.
 *
 * Al crear un acuerdo se guarda una COPIA del texto vigente: si la
 * administración lo cambia después, los acuerdos ya creados (y firmados) no
 * cambian.
 */

export const CLAUSULAS_ACUERDO_DEFAULT = [
  'Reconocimiento de la deuda. El propietario reconoce que debe a la copropiedad la suma indicada en este acuerdo, por las cuotas de administración de los meses aquí señalados.',
  'Forma de pago. Pagará el abono inicial y las cuotas en los valores y fechas de la tabla, por los medios de pago del conjunto. Cada pago se registra en GoPase y la administración lo confirma.',
  'Plazo de gracia. Cada cuota puede pagarse hasta {diasGracia} días después de su fecha límite sin que el acuerdo se considere incumplido.',
  'Cuotas corrientes. Mientras dure el acuerdo, el propietario seguirá pagando las cuotas ordinarias de administración de cada mes. Dejar de pagarlas también es incumplimiento.',
  'Incumplimiento. Si una cuota no se paga dentro del plazo de gracia, el acuerdo termina, se pierde cualquier beneficio, el saldo pendiente se hace exigible de inmediato y la administración podrá iniciar el cobro conforme a la Ley 675 de 2001 y al reglamento de propiedad horizontal.',
  'Paz y salvo. Mientras el acuerdo esté activo no se expide paz y salvo. Se expide cuando el propietario termine de pagarlo y esté al día.',
  'Aceptación y firma. El acuerdo entra en vigencia cuando el propietario lo firma en GoPase. Las partes aceptan la firma electrónica para este documento (Ley 527 de 1999).',
].join('\n\n');

export const MAX_TEXTO_CLAUSULAS = 8000;
export const MAX_CLAUSULAS_ADICIONALES = 1500;

/** Limpia el texto que escribe la administración (vacío = usar el de GoPase). */
export function limpiarTexto(t: unknown, max: number): string {
  return String(t ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

/** Párrafos → cláusulas { titulo, texto }, con las variables reemplazadas. */
export function clausulas(texto: string, vars: { diasGracia?: number }): Array<{ titulo: string; texto: string }> {
  const base = (texto || CLAUSULAS_ACUERDO_DEFAULT).replace(/\{diasGracia\}/g, String(vars.diasGracia ?? 5));
  return base
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((p) => {
      const m = /^([^.]{2,60})\.\s+(.+)$/.exec(p);
      return m ? { titulo: m[1].trim(), texto: m[2].trim() } : { titulo: '', texto: p };
    });
}

export const numeroAcuerdo = (anio: number, consecutivo: number) => `AP-${anio}-${String(consecutivo).padStart(4, '0')}`;

/** ¿El propietario ya firmó (o el acuerdo no requiere firma en la app)? */
export const firmaCompleta = (a: any) => a?.requiereFirma !== true || !!a?.firmaPropietario?.fecha;

/** Estado del acuerdo para la verificación pública. */
export function estadoDocumentoAcuerdo(a: any): 'por_firmar' | 'activo' | 'cumplido' | 'terminado' {
  const e = String(a?.estado || '');
  if (['incumplido', 'anulado'].includes(e)) return 'terminado';
  if (['liquidado', 'cumplido', 'finalizado'].includes(e)) return 'cumplido';
  if (!firmaCompleta(a)) return 'por_firmar';
  return 'activo';
}
