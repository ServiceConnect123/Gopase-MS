/**
 * Recordatorio de mora por WhatsApp: a quién se le escribe y qué se le dice.
 *
 * Antes el admin elegía UN mes y a todos los que no lo tenían confirmado les
 * llegaba el mismo texto ({nombre}, {mes}, {año}), incluso por el mes en curso
 * que aún no vencía. Ahora cada persona recibe un mensaje con SUS meses en mora
 * y su total, en tres tonos:
 *   - 1 mes: recordatorio corto.
 *   - 2 meses: recordatorio con los dos meses.
 *   - 3 o más (más de 2): se ofrece un acuerdo de pago.
 * Funciones puras (sin Firebase) para poder probarlas.
 */

export const MESES_MORA = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

export interface MesMora {
  mes: string;
  anio: number;
}

/** Plantillas editables. Variables: {saludo} {nombre} {meses} {total} {cantidad} {conjunto}. */
export interface PlantillasMora {
  uno: string;
  dos: string;
  acuerdo: string;
}

export const PLANTILLAS_MORA: PlantillasMora = {
  uno:
    '{saludo} Te saludamos de la administración de {conjunto}. Según nuestros registros está pendiente la cuota de *{meses}* ({total}). Si ya la pagaste, responde a este mensaje con el comprobante y lo revisamos. ¡Gracias!',
  dos:
    '{saludo} Te escribimos de la administración de {conjunto}. Tienes pendientes *{meses}* ({total}). Si ya pagaste, envíanos el comprobante; si no, puedes ponerte al día cuando te quede bien este mes. ¡Gracias por tu apoyo!',
  acuerdo:
    '{saludo} Desde la administración de {conjunto} vemos que hay *{cantidad} meses pendientes* ({meses}, {total}). Sabemos que a veces las cuentas se acumulan; por eso podemos ofrecerte un *acuerdo de pago* en cuotas que se ajuste a ti. Responde a este mensaje y lo revisamos juntos, o entra a GoPase → Acuerdos.',
};

/** Saludos que se alternan (por persona) para que los mensajes no sean idénticos. */
const SALUDOS = ['Hola, {nombre} 👋.', '¡Hola, {nombre}! 👋', 'Buen día, {nombre} 👋.', 'Hola, {nombre}. ¿Cómo estás? 👋'];

/**
 * Meses en mora a partir de los códigos mes a mes por año (los de la lista de
 * Pagos: p pagado, c por confirmar, m pendiente vencido, d disponible, n no
 * aplica). Se cuenta DESDE EL ÚLTIMO MES PAGADO HACIA ADELANTE: los 'm' que
 * quedan antes del último mes pagado (o por confirmar) no se cobran en el
 * recordatorio. Quien no tiene ningún mes pagado cuenta todos sus 'm'.
 * El mes en curso no cuenta (aún no vence) y el anterior tampoco durante la
 * gracia (los primeros `diasGracia` días del mes).
 */
export function mesesEnMora(codigosPorAnio: Record<number, string>, hoy: Date, diasGracia = 10): MesMora[] {
  const anios = Object.keys(codigosPorAnio).map(Number).sort((a, b) => a - b);
  const actual = hoy.getFullYear() * 12 + hoy.getMonth();
  const enGracia = hoy.getDate() <= Math.max(0, diasGracia);
  const todos: Array<{ idx: number; codigo: string; mes: MesMora }> = [];
  for (const anio of anios) {
    const codes = String(codigosPorAnio[anio] || '');
    for (let i = 0; i < 12; i++) todos.push({ idx: anio * 12 + i, codigo: codes[i] || '', mes: { mes: MESES_MORA[i], anio } });
  }
  // Último mes pagado o reportado (por confirmar): de ahí hacia adelante.
  const ultimoPago = todos.reduce((max, t) => (t.codigo === 'p' || t.codigo === 'c' ? Math.max(max, t.idx) : max), -Infinity);
  return todos
    .filter((t) => t.codigo === 'm' && t.idx > ultimoPago)
    .filter((t) => t.idx < actual) // el mes en curso (o futuro) aún no vence
    .filter((t) => !(enGracia && t.idx === actual - 1))
    .map((t) => t.mes);
}

const idxDe = (m: MesMora) => m.anio * 12 + MESES_MORA.indexOf(m.mes);

/**
 * Meses en palabras: "noviembre", "octubre y noviembre", "julio a noviembre"
 * (seguidos), "marzo, mayo y junio"; con el año si cruzan de año o no es el
 * actual ("noviembre 2025 a enero 2026").
 */
export function textoMeses(meses: MesMora[], anioActual: number): string {
  if (!meses.length) return '';
  const orden = [...meses].sort((a, b) => idxDe(a) - idxDe(b));
  const variosAnios = new Set(orden.map((m) => m.anio)).size > 1;
  const conAnio = variosAnios || orden.some((m) => m.anio !== anioActual);
  const nombre = (m: MesMora, anio: boolean) => `${m.mes.toLowerCase()}${anio ? ` ${m.anio}` : ''}`;
  const seguidos = orden.every((m, i) => i === 0 || idxDe(m) === idxDe(orden[i - 1]) + 1);
  if (orden.length === 1) return nombre(orden[0], conAnio);
  if (seguidos && orden.length >= 3) {
    return `${nombre(orden[0], variosAnios)} a ${nombre(orden[orden.length - 1], conAnio)}`;
  }
  const partes = orden.map((m) => nombre(m, variosAnios));
  const texto = `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`;
  return conAnio && !variosAnios ? `${texto} ${orden[0].anio}` : texto;
}

/** "ADOLFO IGLESIAS" → "Adolfo" (primer nombre, en mayúscula inicial). */
export function nombrePila(nombre: unknown): string {
  const w = String(nombre ?? '').trim().split(/\s+/)[0] || '';
  return w ? w.charAt(0).toLocaleUpperCase('es-CO') + w.slice(1).toLocaleLowerCase('es-CO') : '';
}

export const pesosCOP = (n: number) => `$${Math.round(n).toLocaleString('es-CO')}`;

/** Número estable por usuario (para alternar el saludo siempre igual para la misma persona). */
function semilla(s: string): number {
  // FNV-1a de 32 bits: reparte bien aun con usuarios cortos y parecidos.
  let h = 0x811c9dc5;
  for (const c of String(s || '')) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Datos de una persona para la plantilla, y cuál de las tres usa. */
export function variablesRecordatorio(input: {
  usuario: string;
  nombre: string;
  meses: MesMora[];
  cuota: number;
  conjunto: string;
  hoy?: Date;
}): { tipo: keyof PlantillasMora; variables: Record<string, string> } {
  const hoy = input.hoy || new Date();
  const cantidad = input.meses.length;
  const nombre = nombrePila(input.nombre) || 'vecino';
  return {
    tipo: cantidad <= 1 ? 'uno' : cantidad === 2 ? 'dos' : 'acuerdo',
    variables: {
      saludo: SALUDOS[semilla(input.usuario) % SALUDOS.length].replace(/\{nombre\}/g, nombre),
      nombre,
      meses: textoMeses(input.meses, hoy.getFullYear()),
      total: input.cuota > 0 ? pesosCOP(input.cuota * cantidad) : 'el valor de la cuota',
      cantidad: String(cantidad),
      conjunto: input.conjunto || 'tu conjunto',
    },
  };
}

/** Reemplaza {variable} en la plantilla. */
export function aplicarPlantilla(plantilla: string, variables: Record<string, string>): string {
  return String(plantilla || '').replace(/\{(\w+)\}/g, (todo, k) => (k in variables ? variables[k] : todo)).trim();
}

/** Mensaje de recordatorio para una persona. */
export function armarRecordatorio(input: {
  usuario: string;
  nombre: string;
  meses: MesMora[];
  cuota: number;
  conjunto: string;
  hoy?: Date;
  plantillas?: Partial<PlantillasMora>;
}): string {
  if (!input.meses.length) return '';
  const p = { ...PLANTILLAS_MORA, ...Object.fromEntries(Object.entries(input.plantillas || {}).filter(([, v]) => String(v || '').trim())) };
  const { tipo, variables } = variablesRecordatorio(input);
  return aplicarPlantilla(p[tipo], variables);
}
