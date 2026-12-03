/**
 * Exportar balances de los tipos de recaudo distintos al de administración
 * (fondo por defecto). Reglas puras: arman las filas del Excel a partir del
 * resumen financiero del año (getFinanceSummary).
 */

export interface FilaBalance {
  tipo: string;
  caja: string;
  usoRestringido: string;
  saldoInicial: number | null;
  recaudado: number;
  gastado: number;
  traslados: number;
  ajustes: number | null;
  saldo: number;
  meta: number | null;
}

export interface FilaMovimiento { fecha: string; tipoRecaudo: string; movimiento: string; descripcion: string; monto: number }

const n = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * Una fila por tipo de recaudo que no sea el de administración.
 * - Con caja propia: saldo propio con arrastre (saldo inicial + ingresos − gastos ± ajustes ± traslados).
 * - Sin caja propia: su dinero vive en la caja general; se muestra lo recaudado,
 *   lo gastado y el neto del año.
 */
export function filasBalances(resumen: { porFondo?: any[]; cajas?: any[] }): FilaBalance[] {
  const cajas = new Map((resumen.cajas || []).map((c: any) => [n(c.nombre), c]));
  return (resumen.porFondo || [])
    .filter((f: any) => !f.esDefault)
    .map((f: any) => {
      const c = cajas.get(n(f.nombre));
      const meta = Number(f.metaAnual) || 0;
      if (c) {
        return {
          tipo: String(f.nombre),
          caja: 'Caja propia',
          usoRestringido: c.usoRestringido ? 'Sí' : 'No',
          saldoInicial: Number(c.saldoInicial) || 0,
          recaudado: Number(c.ingresos) || 0,
          gastado: Number(c.gastos) || 0,
          traslados: Number(c.traslados) || 0,
          ajustes: Number(c.ajuste) || 0,
          saldo: Number(c.saldoCaja) || 0,
          meta: meta || null,
        };
      }
      return {
        tipo: String(f.nombre),
        caja: 'Caja general',
        usoRestringido: 'No',
        saldoInicial: null,
        recaudado: Number(f.recaudado) || 0,
        gastado: Number(f.gastado) || 0,
        traslados: Number(f.trasladado) || 0,
        ajustes: null,
        saldo: Number(f.neto) || 0,
        meta: meta || null,
      };
    });
}

/** Movimientos del año de las cajas propias de esos tipos de recaudo (ingresos, gastos y traslados). */
export function filasMovimientos(resumen: { movimientos?: any[]; cajas?: any[] }): FilaMovimiento[] {
  const propias = new Set((resumen.cajas || []).map((c: any) => n(c.nombre)));
  return (resumen.movimientos || [])
    .filter((m: any) => propias.has(n(m.caja)))
    .map((m: any) => ({
      fecha: String(m.fecha || '').slice(0, 10),
      tipoRecaudo: String(m.caja),
      movimiento: String(m.tipo),
      descripcion: String(m.descripcion || ''),
      monto: Number(m.monto) || 0,
    }))
    .sort((a, b) => a.tipoRecaudo.localeCompare(b.tipoRecaudo) || b.fecha.localeCompare(a.fecha));
}

/** Traslados del año en los que participa alguno de esos tipos de recaudo. */
export function filasTraslados(resumen: { traslados?: any[]; porFondo?: any[] }) {
  const otros = new Set((resumen.porFondo || []).filter((f: any) => !f.esDefault).map((f: any) => n(f.nombre)));
  return (resumen.traslados || [])
    .filter((t: any) => otros.has(n(t.desde)) || otros.has(n(t.hacia)))
    .map((t: any) => ({
      fecha: String(t.fecha || '').slice(0, 10),
      desde: String(t.desde),
      hacia: String(t.hacia),
      monto: Number(t.monto) || 0,
      tipo: t.prestamo ? (t.devuelto ? 'Préstamo devuelto' : 'Préstamo pendiente') : 'Traslado',
      motivo: String(t.motivo || ''),
    }));
}
