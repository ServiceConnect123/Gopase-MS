// ─────────────────────────────────────────────────────────────────────────────
// Cobros extra (tipos de recaudo obligatorios y voluntarios) — reglas puras.
// Ver docs/reglas-recaudos-y-cajas.md §2–§3.
//
// Un pago de cuota guarda: tipoRecaudo=<fondo>, cobro='cuota', cuotaN=<n>,
//   concepto «<Fondo> · Cuota n de N · <año>».
// Un aporte voluntario: tipoRecaudo=<fondo>, cobro='aporte',
//   concepto «<Fondo> · Aporte · <año>».
// El año va en el concepto porque Finanzas y Pagos agrupan por el año del
// concepto. No lleva nombre de mes: así nunca se confunde con un mes de
// administración.
// ─────────────────────────────────────────────────────────────────────────────

export type EstadoCuota = 'pagada' | 'revision' | 'vencida' | 'pendiente';

export interface CuotaUnidad {
  n: number;
  vence: string;
  valor: number;
  estado: EstadoCuota;
  pagoId?: string;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const estadoPago = (p: any) => norm(p?.estado);
const esConfirmado = (p: any) => ['confirmado', 'parcial'].includes(estadoPago(p));
const esPendiente = (p: any) => ['pendiente', 'procesando'].includes(estadoPago(p));

export const fondoDePago = (p: any) => String(p?.tipoRecaudo || 'Administración').trim() || 'Administración';

/** Número de cuota de un pago (campo cuotaN o «Cuota n de» en el concepto). */
export function cuotaDePago(p: any): number {
  const n = Number(p?.cuotaN);
  if (n > 0) return n;
  const m = String(p?.concepto || '').match(/Cuota\s+(\d+)\s+de\s+\d+/i);
  return m ? Number(m[1]) : 0;
}

export function conceptoCuota(fondo: string, n: number, total: number, anio: number): string {
  return `${fondo} · Cuota ${n} de ${total} · ${anio}`;
}

export function conceptoAporte(fondo: string, anio: number): string {
  return `${fondo} · Aporte · ${anio}`;
}

/** ¿El fondo está abierto para cobrar? (activo y, si tiene cierre, sin pasar). */
export function fondoAbierto(f: any, hoy: string): boolean {
  if (f?.estado === 'cerrado') return false;
  if (f?.modalidad === 'voluntario' && f?.fechaCierre && String(f.fechaCierre) < hoy) return false;
  return true;
}

/**
 * Estado de cada cuota de un cobro obligatorio para UNA unidad, a partir de sus
 * pagos de ese fondo. Un rechazado no cuenta.
 */
export function cuotasDeUnidad(fondo: any, pagosUnidad: any[], hoy: string): CuotaUnidad[] {
  const plan: any[] = Array.isArray(fondo?.cuotas) ? fondo.cuotas : [];
  const delFondo = pagosUnidad.filter((p) => norm(fondoDePago(p)) === norm(fondo?.nombre));
  return plan.map((c) => {
    const n = Number(c.n);
    const pagos = delFondo.filter((p) => cuotaDePago(p) === n);
    const conf = pagos.find(esConfirmado);
    const pend = pagos.find(esPendiente);
    let estado: EstadoCuota;
    if (conf) estado = 'pagada';
    else if (pend) estado = 'revision';
    else if (String(c.vence) < hoy) estado = 'vencida';
    else estado = 'pendiente';
    const out: CuotaUnidad = { n, vence: String(c.vence), valor: Number(c.valor) || 0, estado };
    const p = conf || pend;
    if (p?.id) out.pagoId = String(p.id);
    return out;
  });
}

/** Resumen de un cobro obligatorio para una unidad. */
export function resumenObligatorio(cuotas: CuotaUnidad[]) {
  const pagadas = cuotas.filter((c) => c.estado === 'pagada').length;
  const faltante = cuotas.filter((c) => c.estado !== 'pagada').reduce((s, c) => s + c.valor, 0);
  const vencidas = cuotas.filter((c) => c.estado === 'vencida');
  // Lo siguiente por pagar: la vencida más antigua o la próxima pendiente.
  const siguiente = cuotas.find((c) => c.estado === 'vencida') || cuotas.find((c) => c.estado === 'pendiente') || null;
  return {
    pagadas,
    total: cuotas.length,
    faltante,
    vencidas: vencidas.length,
    deudaVencida: vencidas.reduce((s, c) => s + c.valor, 0),
    siguiente,
  };
}

/** Recaudo confirmado de un fondo (todo el conjunto) y aportes de la unidad en el año. */
export function resumenVoluntario(fondo: any, pagosConjunto: any[], usuario: string, anio: number) {
  const delFondo = pagosConjunto.filter((p) => norm(fondoDePago(p)) === norm(fondo?.nombre) && esConfirmado(p));
  const recaudado = delFondo.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
  const meta = Number(fondo?.metaMensual) || 0;
  const misAportesAnio = delFondo
    .filter((p) => norm(p.usuario) === norm(usuario) && String(p.fecha || p.createdAt || '').startsWith(String(anio)))
    .reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
  return { recaudado, meta, pct: meta > 0 ? Math.min(100, Math.round((recaudado / meta) * 100)) : null, misAportesAnio };
}

export type LineaExtra = { fondo: string; cuota?: number; monto?: number };

/**
 * Valida una línea de cobro extra que envía un pago compuesto. Devuelve el
 * pago a crear (sin id) o un mensaje.
 */
export function validarLineaExtra(
  linea: LineaExtra,
  fondo: any | undefined,
  ctx: { usuario: string; tarifaId?: string; pagosUnidad: any[]; hoy: string; esPersonal: boolean; aplica: (f: any) => boolean },
): { ok: true; concepto: string; valor: number; cobro: 'cuota' | 'aporte'; cuotaN?: number } | { ok: false; message: string } {
  const nombre = String(linea?.fondo || '').trim();
  if (!fondo) return { ok: false, message: `El cobro «${nombre}» no existe.` };
  if (fondo.esDefault === true) return { ok: false, message: 'La administración se paga por meses.' };
  if (!fondoAbierto(fondo, ctx.hoy)) return { ok: false, message: `«${fondo.nombre}» ya está cerrado.` };
  if (!ctx.esPersonal && fondo.visibleParaPropietario === false) return { ok: false, message: `El cobro «${fondo.nombre}» no está disponible.` };
  if (!ctx.aplica(fondo)) return { ok: false, message: `«${fondo.nombre}» no aplica a esta unidad.` };
  const anio = Number(ctx.hoy.slice(0, 4));

  if (fondo.modalidad === 'obligatorio') {
    const n = Number(linea.cuota);
    const cuotas = cuotasDeUnidad(fondo, ctx.pagosUnidad, ctx.hoy);
    const c = cuotas.find((x) => x.n === n);
    if (!c) return { ok: false, message: `«${fondo.nombre}» no tiene la cuota ${linea.cuota}.` };
    if (c.estado === 'pagada') return { ok: false, message: `La cuota ${n} de «${fondo.nombre}» ya está pagada.` };
    if (c.estado === 'revision') return { ok: false, message: `La cuota ${n} de «${fondo.nombre}» ya tiene un pago por confirmar.` };
    return { ok: true, concepto: conceptoCuota(fondo.nombre, n, cuotas.length, anio), valor: c.valor, cobro: 'cuota', cuotaN: n };
  }
  // Voluntario, o un fondo antiguo sin modalidad (se trata como aporte libre).
  if (fondo.modalidad === 'voluntario' || !fondo.modalidad || fondo.modalidad === 'libre') {
    const monto = Math.round(Number(linea.monto) || 0);
    if (monto <= 0) return { ok: false, message: `Escribe cuánto aportas a «${fondo.nombre}».` };
    return { ok: true, concepto: conceptoAporte(fondo.nombre, anio), valor: monto, cobro: 'aporte' };
  }
  return { ok: false, message: `«${fondo.nombre}» no se puede pagar así.` };
}

// ─── Vista del administrador (Inicio y Pagos) ────────────────────────────────

export interface UnidadRef { usuario: string; nombre: string; unidad: string; telefono: string; tarifaId?: string }

/** Cuota «actual» de un plan: la primera que no ha vencido o, si ya vencieron todas, la última. */
export function cuotaActual(plan: Array<{ n: number; vence: string; valor: number }>, hoy: string) {
  if (!plan.length) return null;
  return plan.find((c) => String(c.vence) >= hoy) || plan[plan.length - 1];
}

/**
 * Resumen de un cobro obligatorio en el conjunto: matriz unidad × cuota,
 * cuántas unidades pagaron la cuota actual, recaudado y esperado, y deudores
 * (unidades con cuotas vencidas).
 */
export function resumenObligatorioConjunto(fondo: any, unidades: UnidadRef[], pagosPorUsuario: (u: string) => any[], hoy: string) {
  const plan: any[] = Array.isArray(fondo?.cuotas) ? fondo.cuotas : [];
  const actual = cuotaActual(plan, hoy);
  const filas = unidades.map((u) => {
    const cuotas = cuotasDeUnidad(fondo, pagosPorUsuario(u.usuario), hoy);
    const r = resumenObligatorio(cuotas);
    const pagado = cuotas.filter((c) => c.estado === 'pagada').reduce((s, c) => s + c.valor, 0);
    return { ...u, cuotas: cuotas.map((c) => ({ n: c.n, estado: c.estado, valor: c.valor })), pagado, vencidas: r.vencidas, deudaVencida: r.deudaVencida, faltante: r.faltante };
  });
  const pagaronActual = actual ? filas.filter((f) => f.cuotas.find((c) => c.n === actual.n)?.estado === 'pagada').length : 0;
  const recaudado = filas.reduce((s, f) => s + f.pagado, 0);
  const esperado = plan.reduce((s, c) => s + (Number(c.valor) || 0), 0) * unidades.length;
  // Por recordar: deben una cuota vencida o la actual (sin pago ni revisión).
  const porRecordar = filas.filter((f) => f.cuotas.some((c) => c.estado === 'vencida' || (actual && c.n === actual.n && c.estado === 'pendiente')));
  return {
    cuotaActual: actual ? { n: Number(actual.n), vence: String(actual.vence), valor: Number(actual.valor) || 0 } : null,
    totalCuotas: plan.length,
    unidades: unidades.length,
    pagaronActual,
    recaudado,
    esperado,
    porRecordar: porRecordar.map((f) => f.usuario),
    deudores: filas.filter((f) => f.vencidas > 0),
    filas,
  };
}
