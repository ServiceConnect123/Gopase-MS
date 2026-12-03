/**
 * Aportes por propietario a un tipo de recaudo (exportar desde "Ver detalle").
 * Reglas puras: una fila por propietario con lo que ha aportado, y el listado
 * de pagos del recaudo.
 */

export interface PropRef { usuario: string; nombre: string; unidad: string; telefono: string }

export interface FilaAporte {
  nombre: string;
  unidad: string;
  telefono: string;
  aportado: number;
  pagos: number;
  enRevision: number;
  ultimoPago: string;
  /** Solo recaudos obligatorios (por cuotas). */
  cuotasPagadas?: string;
  faltante?: number;
  cuotasVencidas?: number;
  deudaVencida?: number;
}

const n = (v: unknown) => String(v ?? '').trim().toLowerCase();
const valor = (p: any) => parseFloat(String(p?.valor)) || 0;
/** Confirmado o abonado (parcial) cuenta como aportado. */
export const esAportado = (p: any) => ['confirmado', 'parcial'].includes(n(p?.estado));
/** Reportado por el propietario y aún sin confirmar. */
export const esEnRevision = (p: any) => ['pendiente', 'procesando', 'en revisión', 'en revision', 'por confirmar'].includes(n(p?.estado));

/**
 * Una fila por propietario del conjunto (aunque no haya aportado) más quien haya
 * pagado sin ser propietario hoy. Orden: quien más aportó primero.
 */
export function aportesPorPropietario(
  props: PropRef[],
  pagosDelFondo: any[],
  opts: { filasCuotas?: any[]; nombreDe?: (usuario: string) => PropRef | undefined } = {},
): FilaAporte[] {
  const filas = new Map<string, FilaAporte>();
  const fila = (ref: PropRef): FilaAporte => {
    const k = n(ref.usuario);
    let f = filas.get(k);
    if (!f) {
      f = { nombre: ref.nombre || ref.usuario, unidad: ref.unidad || '', telefono: ref.telefono || '', aportado: 0, pagos: 0, enRevision: 0, ultimoPago: '' };
      filas.set(k, f);
    }
    return f;
  };
  for (const p of props) fila(p);
  for (const p of pagosDelFondo) {
    const u = String(p?.usuario || '');
    if (!u) continue;
    const ref = props.find((x) => n(x.usuario) === n(u)) || opts.nombreDe?.(u) || { usuario: u, nombre: u, unidad: '', telefono: '' };
    const f = fila(ref);
    if (esAportado(p)) {
      f.aportado += valor(p);
      f.pagos += 1;
      const fecha = String(p.fecha || '').slice(0, 10);
      if (fecha > f.ultimoPago) f.ultimoPago = fecha;
    } else if (esEnRevision(p)) {
      f.enRevision += valor(p);
    }
  }
  if (opts.filasCuotas) {
    for (const c of opts.filasCuotas) {
      const f = filas.get(n(c.usuario));
      if (!f) continue;
      const cuotas: any[] = Array.isArray(c.cuotas) ? c.cuotas : [];
      f.cuotasPagadas = `${cuotas.filter((x) => x.estado === 'pagada').length} de ${cuotas.length}`;
      f.faltante = Number(c.faltante) || 0;
      f.cuotasVencidas = Number(c.vencidas) || 0;
      f.deudaVencida = Number(c.deudaVencida) || 0;
    }
  }
  return Array.from(filas.values()).sort((a, b) => b.aportado - a.aportado || a.nombre.localeCompare(b.nombre));
}
