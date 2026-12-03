// ─────────────────────────────────────────────────────────────────────────────
// Tipos de recaudo — reglas puras (sin Firebase), para poder probarlas.
//
// Modalidades (docs/reglas-recaudos-y-cajas.md §2):
//   obligatorio  valor total por unidad en N cuotas mensuales desde el primer
//                cobro. Tiene deudores y recordatorios.
//   voluntario   monto libre con un valor sugerido opcional. Sin deudores.
//   libre        fondos creados antes del asistente (sin modalidad): se pagan
//                por meses sueltos, como hasta ahora.
// Administración (esDefault) no tiene modalidad: se cobra por la cuota.
// ─────────────────────────────────────────────────────────────────────────────

export type Modalidad = 'obligatorio' | 'voluntario' | 'libre';
export type AplicaA = 'todas' | 'tarifa' | 'unidades';
export type EstadoFondo = 'activo' | 'cerrado';

export interface CuotaPlan {
  n: number;
  /** Fecha de vencimiento YYYY-MM-DD. */
  vence: string;
  valor: number;
}

export const MAX_CUOTAS = 36;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD válido o ''. */
export function fechaISO(v: unknown): string {
  const s = String(v ?? '').trim().slice(0, 10);
  if (!ISO.test(s)) return '';
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? s : '';
}

/** Suma meses a una fecha ISO; si el día no existe en el mes destino, usa el último. */
export function sumarMeses(iso: string, meses: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1 + meses, 1));
  const ultimo = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(d, ultimo));
  return base.toISOString().slice(0, 10);
}

/**
 * Plan de cuotas mensuales: el valor total se reparte en N cuotas enteras; la
 * diferencia por redondeo va en la última para que la suma sea exacta.
 */
export function planDeCuotas(valorTotal: number, numCuotas: number, primerCobro: string): CuotaPlan[] {
  const total = Math.max(0, Math.round(Number(valorTotal) || 0));
  const n = Math.min(MAX_CUOTAS, Math.max(1, Math.floor(Number(numCuotas) || 1)));
  const inicio = fechaISO(primerCobro);
  if (!total || !inicio) return [];
  const base = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => ({
    n: i + 1,
    vence: sumarMeses(inicio, i),
    valor: i === n - 1 ? total - base * (n - 1) : base,
  }));
}

/** Modalidad efectiva de un fondo guardado. */
export function modalidadDe(f: any): Modalidad | null {
  if (f?.esDefault === true) return null;
  const m = String(f?.modalidad || '').toLowerCase();
  return m === 'obligatorio' || m === 'voluntario' ? m : 'libre';
}

/**
 * Valida y normaliza la configuración de cobro que llega del asistente.
 * Devuelve el patch a guardar o un mensaje de error.
 */
export function normalizarCobro(dto: any): { ok: true; patch: Record<string, any> } | { ok: false; message: string } {
  const modalidad = String(dto?.modalidad || '').toLowerCase();
  if (modalidad !== 'obligatorio' && modalidad !== 'voluntario') {
    return { ok: false, message: 'Elige cómo se cobra: obligatorio o voluntario.' };
  }
  const aplicaA = (['todas', 'tarifa', 'unidades'].includes(String(dto?.aplicaA)) ? dto.aplicaA : 'todas') as AplicaA;
  const tarifas = Array.isArray(dto?.tarifas) ? dto.tarifas.map(String).filter(Boolean) : [];
  const unidades = Array.isArray(dto?.unidades) ? dto.unidades.map(String).filter(Boolean) : [];
  if (aplicaA === 'tarifa' && tarifas.length === 0) return { ok: false, message: 'Elige al menos una tarifa.' };
  if (aplicaA === 'unidades' && unidades.length === 0) return { ok: false, message: 'Elige al menos una unidad.' };

  const fechaPrimerCobro = fechaISO(dto?.fechaPrimerCobro);
  const patch: Record<string, any> = {
    modalidad,
    descripcion: String(dto?.descripcion ?? '').trim().slice(0, 500),
    aplicaA,
    tarifas: aplicaA === 'tarifa' ? tarifas : [],
    unidades: aplicaA === 'unidades' ? unidades : [],
    fechaPrimerCobro,
  };

  if (modalidad === 'obligatorio') {
    const valorTotal = Math.round(Number(dto?.valorTotal) || 0);
    const numCuotas = Math.floor(Number(dto?.numCuotas) || 0);
    if (valorTotal <= 0) return { ok: false, message: 'Escribe el valor total por unidad.' };
    if (numCuotas < 1 || numCuotas > MAX_CUOTAS) return { ok: false, message: `El número de cuotas va de 1 a ${MAX_CUOTAS}.` };
    if (!fechaPrimerCobro) return { ok: false, message: 'Elige la fecha del primer cobro.' };
    const cuotas = planDeCuotas(valorTotal, numCuotas, fechaPrimerCobro);
    Object.assign(patch, {
      valorTotal,
      numCuotas,
      cuotas,
      montoSugerido: 0,
      // La última cuota marca el cierre del cobro.
      fechaCierre: cuotas[cuotas.length - 1].vence,
    });
  } else {
    const fechaCierre = fechaISO(dto?.fechaCierre);
    if (fechaCierre && fechaPrimerCobro && fechaCierre < fechaPrimerCobro) {
      return { ok: false, message: 'La fecha de cierre no puede ser antes del primer cobro.' };
    }
    Object.assign(patch, {
      valorTotal: 0,
      numCuotas: 0,
      cuotas: [],
      montoSugerido: Math.max(0, Math.round(Number(dto?.montoSugerido) || 0)),
      fechaCierre,
    });
  }
  return { ok: true, patch };
}

/** ¿El cobro aplica a esta unidad? (usuario = username; tarifaId de su perfil). */
export function aplicaAUnidad(f: any, usuario: string, tarifaId?: string): boolean {
  if (f?.esDefault === true) return true;
  const a = String(f?.aplicaA || 'todas');
  if (a === 'unidades') return (f.unidades || []).map(String).includes(String(usuario));
  if (a === 'tarifa') return (f.tarifas || []).map(String).includes(String(tarifaId || 'base'));
  return true;
}

/** ¿Un fondo tiene pagos? (por nombre normalizado; pagos antiguos sin tipo = Administración). */
export function fondoTienePagos(nombre: string, pagos: any[]): boolean {
  const n = String(nombre || '').trim().toLowerCase();
  return pagos.some((p) => String(p?.tipoRecaudo || p?.dato_8 || 'Administración').trim().toLowerCase() === n);
}
