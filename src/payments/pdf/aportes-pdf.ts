import { PdfDoc, hex, Rgb } from './pdf-mini';
import { DMSANS_BOLD, DMSANS_REGULAR, DMSANS_SEMIBOLD } from './fuentes-pdf';
import type { FilaAporte } from '../aportes-recaudo.rules';

/**
 * PDF de "Aportes por propietario" de un tipo de recaudo, con el estilo de la
 * app (fondo azul oscuro, filas con estado y monto). Carta vertical.
 */

export interface DatosAportesPdf {
  conjunto: string;
  fondo: string;
  modalidad: string;
  hoy: string;
  filas: FilaAporte[];
  pagos: Array<{ fecha: string; propietario: string; unidad: string; concepto: string; estado: string; valor: number }>;
  /** Meta del recaudo (obligatorio: lo esperado de todas las unidades; voluntario: meta configurada). 0 = sin meta. */
  meta: number;
  /** Texto bajo el título, p. ej. "Voluntario · aporte sugerido $25.000 por unidad". */
  descripcion: string;
  /** Si se exporta un solo mes: "Diciembre 2026". Vacío = todo el recaudo. */
  periodo?: string;
}

export const C = {
  bg: hex('#0F1A30'), card: hex('#121F3A'), line: hex('#22314F'), text: hex('#F3F6FB'), muted: hex('#9AA8C1'),
  tealBg: hex('#183A45'), teal: hex('#5EEAD4'), amberBg: hex('#3A3020'), amber: hex('#FBBF24'),
  redBg: hex('#3B2130'), red: hex('#F87171'), greyBg: hex('#22314F'), accent: hex('#6366F1'),
};
export const R = DMSANS_REGULAR, S = DMSANS_SEMIBOLD, B = DMSANS_BOLD;

export const dinero = (v: number) => {
  const r = Math.round(Number(v) || 0);
  return (r < 0 ? '-$' : '$') + String(Math.abs(r)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

type Estado = 'aporto' | 'revision' | 'sin';
export function estadoDeFila(f: FilaAporte): Estado {
  if (f.aportado > 0) return 'aporto';
  if (f.enRevision > 0) return 'revision';
  return 'sin';
}

const PILL: Record<string, [string, Rgb, Rgb]> = {
  aporto: ['Aportó', C.tealBg, C.teal],
  revision: ['En revisión', C.amberBg, C.amber],
  sin: ['Sin aportar', C.redBg, C.red],
};
function pillDePago(estado: string): [string, Rgb, Rgb] {
  const e = String(estado || '').trim().toLowerCase();
  if (e === 'confirmado') return ['Confirmado', C.tealBg, C.teal];
  if (e === 'parcial') return ['Abono', C.tealBg, C.teal];
  if (['pendiente', 'procesando', 'en revisión', 'en revision', 'por confirmar'].includes(e)) return ['En revisión', C.amberBg, C.amber];
  if (e === 'rechazado') return ['Rechazado', C.redBg, C.red];
  return [estado || '—', C.greyBg, C.muted];
}

/** Resumen de participación: cuántos propietarios aportaron del total. */
export function participacion(filas: FilaAporte[]) {
  const total = filas.length;
  const aportaron = filas.filter((f) => estadoDeFila(f) === 'aporto').length;
  const revision = filas.filter((f) => estadoDeFila(f) === 'revision').length;
  return { total, aportaron, revision, sin: total - aportaron - revision, pct: total ? Math.round((aportaron * 100) / total) : 0 };
}

export function pdfAportesRecaudo(d: DatosAportesPdf): Buffer {
  const W = 612, H = 792, M = 40;
  const doc = new PdfDoc({ ancho: W, alto: H, fuentes: [R, S, B], titulo: `Aportes · ${d.fondo}${d.periodo ? ` · ${d.periodo}` : ''} · ${d.conjunto}` });
  const fondoPagina = () => doc.rect(0, 0, W, H, { fill: C.bg });
  const pie = () => {
    doc.texto(M, 22, `Generado por GoPase el ${d.hoy} · ${d.conjunto}`, R, 8, C.muted);
    doc.texto(W - M, 22, `Página ${doc.numeroPagina}`, R, 8, C.muted, 'der');
  };
  const nuevaPagina = () => {
    pie();
    doc.nuevaPagina();
    fondoPagina();
    doc.texto(M, H - 34, doc.ajustar(`${d.fondo}${d.periodo ? ` · ${d.periodo}` : ''} · ${d.conjunto}`, S, 9, W - 2 * M), S, 9, C.muted);
    return H - 56;
  };
  const pill = (xDer: number, yMid: number, [t, bg, fg]: [string, Rgb, Rgb]) => {
    const w = doc.ancho_(t, S, 9) + 18;
    doc.roundRect(xDer - w, yMid - 9, w, 18, 9, { fill: bg });
    doc.texto(xDer - w + 9, yMid - 3.2, t, S, 9, fg);
  };
  const seccion = (y: number, titulo: string, sub: string) => {
    doc.texto(M, y, titulo, B, 13, C.text);
    doc.texto(M, y - 14, sub, R, 9, C.muted);
    return y - 26;
  };
  /** Filas tipo tarjeta (como la lista de pagos de la app); salta de página si hace falta. */
  const filas = (y: number, items: Array<{ t: string; s: string; pill: [string, Rgb, Rgb]; monto: number }>) => {
    const alto = 44;
    let i = 0;
    while (i < items.length) {
      const cabe = Math.max(1, Math.floor((y - 50) / alto));
      const bloque = items.slice(i, i + cabe);
      const h = alto * bloque.length;
      doc.roundRect(M, y - h, W - 2 * M, h, 10, { fill: C.card, stroke: C.line });
      bloque.forEach((it, k) => {
        const top = y - k * alto;
        if (k) doc.linea(M, top, W - M, top, C.line);
        const maxT = W - 2 * M - 230;
        doc.texto(M + 14, top - 18, doc.ajustar(it.t, B, 11, maxT), B, 11, C.text);
        doc.texto(M + 14, top - 32, doc.ajustar(it.s, R, 9, maxT), R, 9, C.muted);
        pill(W - M - 100, top - alto / 2, it.pill);
        doc.texto(W - M - 14, top - alto / 2 - 4, dinero(it.monto), B, 11.5, it.monto ? C.text : C.muted, 'der');
      });
      i += bloque.length;
      y -= h;
      if (i < items.length) y = nuevaPagina();
    }
    return y;
  };

  // ---------- Página 1 ----------
  fondoPagina();
  doc.roundRect(M, H - 62, 26, 26, 7, { fill: C.accent });
  doc.texto(M + 13, H - 53.5, 'G', B, 13, C.text, 'centro');
  doc.texto(M + 34, H - 47, 'GoPase', B, 12, C.text);
  doc.texto(M + 34, H - 59, doc.ajustar(d.conjunto, R, 9, 300), R, 9, C.muted);
  doc.texto(W - M, H - 47, `Corte al ${d.hoy}`, R, 9, C.muted, 'der');

  const enMes = d.periodo ? ` en ${d.periodo.toLowerCase()}` : '';
  doc.texto(M, H - 98, d.periodo ? `APORTES DE ${d.periodo.toUpperCase()}` : 'APORTES POR PROPIETARIO · TODO EL RECAUDO', S, 9, C.muted);
  doc.texto(M, H - 122, doc.ajustar(d.fondo, B, 22, W - 2 * M), B, 22, C.text);
  if (d.descripcion) doc.texto(M, H - 138, doc.ajustar(d.descripcion, R, 10, W - 2 * M), R, 10, C.muted);

  const total = d.filas.reduce((s, f) => s + (f.aportado || 0), 0);
  const enRevision = d.filas.reduce((s, f) => s + (f.enRevision || 0), 0);
  const p = participacion(d.filas);
  const kpis: Array<[string, string, string]> = [
    ['Recaudado', dinero(total), d.meta > 0 ? `${Math.round((total * 100) / d.meta)}% de ${dinero(d.meta)}` : d.periodo ? 'aportado en el mes' : 'aportado a la fecha'],
    ['Aportaron', `${p.aportaron} de ${p.total}`, `propietarios (${p.pct}%)`],
    ['En revisión', dinero(enRevision), 'por confirmar'],
    ['Sin aportar', String(p.sin), 'propietarios'],
  ];
  const y0 = H - 160, gap = 10, kw = (W - 2 * M - gap * 3) / 4;
  kpis.forEach(([lab, val, nota], i) => {
    const x = M + i * (kw + gap);
    doc.roundRect(x, y0 - 70, kw, 70, 10, { fill: C.card, stroke: C.line });
    doc.texto(x + 12, y0 - 18, lab, R, 9, C.muted);
    doc.texto(x + 12, y0 - 41, doc.ajustar(val, B, 17, kw - 20), B, 17, C.text);
    doc.texto(x + 12, y0 - 58, doc.ajustar(nota, R, 8.5, kw - 20), R, 8.5, C.muted);
  });

  // Participación: cuántos propietarios aportaron del total.
  const yp = y0 - 84;
  doc.roundRect(M, yp - 62, W - 2 * M, 62, 10, { fill: C.card, stroke: C.line });
  doc.texto(M + 14, yp - 20, doc.ajustar(`${p.aportaron} de ${p.total} propietarios ${d.periodo ? 'aportaron' : 'han aportado'}${enMes}`, B, 12, W - 2 * M - 80), B, 12, C.text);
  doc.texto(W - M - 14, yp - 20, `${p.pct}%`, B, 12, C.text, 'der');
  const bx = M + 14, bw = W - 2 * M - 28, by = yp - 36;
  doc.roundRect(bx, by, bw, 8, 4, { fill: C.line });
  let x = bx;
  const segs: Array<[number, Rgb]> = [[p.aportaron, C.teal], [p.revision, C.amber], [p.sin, C.red]];
  if (p.total) {
    segs.forEach(([cant, col]) => {
      const w = (bw * cant) / p.total;
      if (w > 0) doc.rect(x, by, w, 8, { fill: col });
      x += w;
    });
    doc.roundRect(bx - 1, by - 1, bw + 2, 10, 5, { stroke: C.card, grosor: 2.2 });
  }
  let lx = bx;
  ([[p.aportaron, C.teal, 'aportaron'], [p.revision, C.amber, 'en revisión'], [p.sin, C.red, 'sin aportar']] as Array<[number, Rgb, string]>).forEach(([cant, col, t]) => {
    doc.circulo(lx + 3.5, yp - 51, 3.5, col);
    const txt = `${cant} ${t}`;
    doc.texto(lx + 11, yp - 54, txt, R, 9, C.muted);
    lx += 11 + doc.ancho_(txt, R, 9) + 18;
  });

  // Por propietario
  let y = seccion(yp - 92, `Por propietario · ${p.aportaron} de ${p.total} aportaron`, d.periodo ? `Aportado = pagos confirmados y abonos hechos${enMes}. De mayor a menor aporte.` : 'Aportado = pagos confirmados y abonos. Ordenado de mayor a menor aporte.');
  const orden = { aporto: 0, revision: 1, sin: 2 } as const;
  const propietarios = [...d.filas].sort((a, b) => orden[estadoDeFila(a)] - orden[estadoDeFila(b)] || b.aportado - a.aportado || a.nombre.localeCompare(b.nombre));
  y = filas(y, propietarios.map((f) => {
    const est = estadoDeFila(f);
    const partes = [f.unidad].filter(Boolean);
    if (est === 'aporto') partes.push(`${f.pagos} ${f.pagos === 1 ? 'pago' : 'pagos'}`, `último ${f.ultimoPago}`);
    else if (est === 'revision') partes.push(`reportó ${dinero(f.enRevision)}, por confirmar`);
    else partes.push('sin pagos registrados');
    if (f.cuotasPagadas) partes.push(`cuotas ${f.cuotasPagadas}`);
    if (f.deudaVencida) partes.push(`vencido ${dinero(f.deudaVencida)}`);
    return { t: f.nombre.toUpperCase(), s: partes.join(' · '), pill: PILL[est], monto: f.aportado };
  }));

  if (y < 80) y = nuevaPagina();
  y -= 12;
  doc.texto(M + 14, y - 8, 'Total aportado', B, 12, C.text);
  doc.texto(W - M - 14, y - 8, dinero(total), B, 12, C.text, 'der');
  y -= 34;

  // Detalle de pagos
  if (y < 160) y = nuevaPagina();
  y = seccion(y, 'Detalle de pagos', d.periodo ? `Pagos registrados${enMes}, del más reciente al más antiguo.` : 'Cada pago registrado en este recaudo, del más reciente al más antiguo.');
  if (d.pagos.length) {
    y = filas(y, d.pagos.map((pg) => ({
      t: String(pg.propietario || '').toUpperCase(),
      s: [pg.fecha, pg.unidad, pg.concepto].filter(Boolean).join(' · '),
      pill: pillDePago(pg.estado),
      monto: pg.valor,
    })));
  } else {
    doc.texto(M, y - 8, d.periodo ? `No hay pagos registrados${enMes}.` : 'Aún no hay pagos registrados en este recaudo.', R, 10, C.muted);
  }

  pie();
  return doc.toBuffer();
}
