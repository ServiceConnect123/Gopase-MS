import { PdfDoc, Rgb } from './pdf-mini';
import { B, C, R, S } from './aportes-pdf';

/**
 * PDF "Estado de pagos" (propietarios al día / en mora), en el estilo de la
 * app: página de resumen con gráficos (dona, cumplimiento por mes) y listado
 * agrupado por gravedad (deben 2 meses → 1 mes → al día).
 *
 * Reglas de lectura:
 *  - "Al día" = pagó los dos meses anteriores (m2 y m1).
 *  - El mes actual no cuenta como deuda: si no ha pagado, sale "por pagar".
 */

export interface DatosEstadoPagos {
  conjunto: string;
  generadoEl: string;
  graciaActiva: boolean;
  diasGracia: number;
  meses: Array<{ label: string }>;
  propietarios: Array<{ nombre: string; parcela: string; usuario: string; m2: string; m1: string; actual: string; alDia: boolean }>;
}

type Grupo = 'dos' | 'uno' | 'aldia';

const pend = (e: string) => String(e || '').trim().toLowerCase() === 'pendiente';
const pagado = (e: string) => String(e || '').trim().toLowerCase() === 'pagado';

/** Meses exigibles que debe (de los dos anteriores). */
export function mesesQueDebe(p: { m2: string; m1: string }): number {
  return (pend(p.m2) ? 1 : 0) + (pend(p.m1) ? 1 : 0);
}

export function grupoDe(p: { m2: string; m1: string; alDia: boolean }): Grupo {
  if (p.alDia) return 'aldia';
  return mesesQueDebe(p) >= 2 ? 'dos' : 'uno';
}

/** Resumen para la página de gráficos. */
export function resumenEstado(d: DatosEstadoPagos) {
  const ps = d.propietarios;
  const total = ps.length;
  const alDia = ps.filter((p) => p.alDia).length;
  const dos = ps.filter((p) => grupoDe(p) === 'dos').length;
  const uno = ps.filter((p) => grupoDe(p) === 'uno').length;
  const porMes = (['m2', 'm1', 'actual'] as const).map((k, i) => {
    const pagaron = ps.filter((p) => pagado(p[k])).length;
    const na = ps.filter((p) => !pagado(p[k]) && !pend(p[k])).length;
    const exigibles = total - na;
    return { label: d.meses[i]?.label || '', pagaron, pendientes: exigibles - pagaron, na, exigibles, pct: exigibles ? Math.round((pagaron * 100) / exigibles) : 0, actual: k === 'actual' };
  });
  return { total, alDia, deben: total - alDia, dos, uno, pctAlDia: total ? Math.round((alDia * 100) / total) : 0, porMes };
}

const mesCorto = (label: string) => {
  const m = String(label || '').trim().split(/\s+/)[0] || '';
  return m.charAt(0).toUpperCase() + m.slice(1, 3).toLowerCase();
};
const capital = (s: string) => String(s || '').toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());

export function pdfEstadoPagos(d: DatosEstadoPagos): Buffer {
  const W = 612, H = 792, M = 40;
  const doc = new PdfDoc({ ancho: W, alto: H, fuentes: [R, S, B], titulo: `Estado de pagos · ${d.conjunto}` });
  const r = resumenEstado(d);
  const [lm2, lm1, lact] = [d.meses[0]?.label || '', d.meses[1]?.label || '', d.meses[2]?.label || ''];

  const fondoPagina = () => doc.rect(0, 0, W, H, { fill: C.bg });
  const pie = () => {
    doc.texto(M, 22, `Generado por GoPase el ${d.generadoEl} · ${d.conjunto}`, R, 8, C.muted);
    doc.texto(W - M, 22, `Página ${doc.numeroPagina}`, R, 8, C.muted, 'der');
  };
  const card = (x: number, y: number, w: number, h: number) => doc.roundRect(x, y, w, h, 10, { fill: C.card, stroke: C.line });
  const pill = (xDer: number, yMid: number, t: string, bg: Rgb, fg: Rgb, size = 9) => {
    const w = doc.ancho_(t, S, size) + 16;
    doc.roundRect(xDer - w, yMid - 8.5, w, 17, 8.5, { fill: bg });
    doc.texto(xDer - w + 8, yMid - size * 0.35, t, S, size, fg);
    return w;
  };
  const leyenda = (x: number, y: number, items: Array<[Rgb, string]>, size = 9) => {
    let lx = x;
    for (const [col, t] of items) {
      doc.circulo(lx + 3.5, y + 3, 3.5, col);
      doc.texto(lx + 11, y, t, R, size, C.muted);
      lx += 11 + doc.ancho_(t, R, size) + 16;
    }
  };

  // ---------- Página 1: resumen ----------
  fondoPagina();
  doc.roundRect(M, H - 62, 26, 26, 7, { fill: C.accent });
  doc.texto(M + 13, H - 53.5, 'G', B, 13, C.text, 'centro');
  doc.texto(M + 34, H - 47, 'GoPase', B, 12, C.text);
  doc.texto(M + 34, H - 59, doc.ajustar(d.conjunto, R, 9, 300), R, 9, C.muted);
  doc.texto(W - M, H - 47, `Corte al ${d.generadoEl}`, R, 9, C.muted, 'der');

  doc.texto(M, H - 98, 'ESTADO DE PAGOS · ADMINISTRACIÓN', S, 9, C.muted);
  doc.texto(M, H - 122, 'Propietarios al día y en mora', B, 22, C.text);
  doc.texto(M, H - 138, doc.ajustar(`${r.total} propietarios · al día = pagó ${lm2.toLowerCase()} y ${lm1.toLowerCase()}`, R, 10, W - 2 * M), R, 10, C.muted);

  // Dona + indicadores
  const top = H - 156;
  const dw = 196, dh = 196;
  card(M, top - dh, dw, dh);
  const cx = M + dw / 2, cy = top - 86;
  doc.dona(cx, cy, 62, 44, [[r.alDia, C.teal], [r.uno, C.amber], [r.dos, C.red]], C.line);
  doc.texto(cx, cy + 2, `${r.pctAlDia}%`, B, 24, C.text, 'centro');
  doc.texto(cx, cy - 14, 'al día', R, 9, C.muted, 'centro');
  doc.texto(M + 14, top - 172, `${r.alDia} al día`, S, 9, C.teal);
  doc.texto(M + dw / 2, top - 172, `${r.deben} deben`, S, 9, C.red, 'centro');
  doc.texto(M + dw - 14, top - 172, `${r.total} total`, S, 9, C.muted, 'der');
  doc.texto(cx, top - 186, 'Proporción de propietarios', R, 8, C.muted, 'centro');

  const gx = M + dw + 12, gw = W - M - gx, kw = (gw - 10) / 2, kh = (dh - 10) / 2;
  const kpis: Array<[string, string, string, Rgb]> = [
    ['Al día', String(r.alDia), `${r.pctAlDia}% de ${r.total} propietarios`, C.teal],
    ['Deben', String(r.deben), `${r.total ? 100 - r.pctAlDia : 0}% de ${r.total} propietarios`, C.red],
    ['Deben 2 meses', String(r.dos), `${mesCorto(lm2)} y ${mesCorto(lm1)} sin pagar`, C.red],
    ['Deben 1 mes', String(r.uno), 'les falta un mes', C.amber],
  ];
  kpis.forEach(([lab, val, nota, col], i) => {
    const x = gx + (i % 2) * (kw + 10), y = top - Math.floor(i / 2) * (kh + 10);
    card(x, y - kh, kw, kh);
    doc.circulo(x + 17, y - 21, 4, col);
    doc.texto(x + 27, y - 24, lab, R, 9.5, C.muted);
    doc.texto(x + 14, y - 58, val, B, 28, C.text);
    doc.texto(x + 14, y - 76, doc.ajustar(nota, R, 8.5, kw - 24), R, 8.5, C.muted);
  });

  // Cumplimiento por mes
  let y = top - dh - 14;
  const ch = 168;
  card(M, y - ch, W - 2 * M, ch);
  doc.texto(M + 14, y - 22, 'Cumplimiento por mes', B, 12, C.text);
  doc.texto(M + 14, y - 36, 'Propietarios que pagaron la cuota de cada mes (sin contar a quienes aún no habían ingresado).', R, 8.5, C.muted);
  const bx = M + 110, bw = W - M - 100 - bx;
  r.porMes.forEach((m, i) => {
    const yy = y - 62 - i * 30;
    doc.texto(M + 14, yy - 3, capital(m.label), S, 10, C.text);
    doc.roundRect(bx, yy - 5, bw, 10, 5, { fill: C.line });
    if (m.exigibles) {
      const wp = (bw * m.pagaron) / m.exigibles;
      if (wp > 0) doc.roundRect(bx, yy - 5, Math.max(wp, 10), 10, 5, { fill: C.teal });
    }
    doc.texto(W - M - 14, yy - 3, `${m.pagaron}/${m.exigibles} · ${m.pct}%`, B, 10, C.text, 'der');
  });
  leyenda(M + 14, y - ch + 14, [[C.teal, 'pagaron'], [C.muted, m0(r.porMes[2]) ? `sin pagar (${mesCorto(lact)} aún está en curso)` : 'sin pagar']], 8.5);
  y -= ch + 14;

  // Aviso de gracia
  if (d.graciaActiva) {
    doc.roundRect(M, y - 30, W - 2 * M, 30, 10, { fill: C.amberBg });
    doc.texto(M + 14, y - 19, doc.ajustar(`Periodo de gracia activo: ${lm1.toLowerCase()} se puede pagar sin mora hasta el día ${d.diasGracia} de ${lact.toLowerCase()}.`, S, 9, W - 2 * M - 28), S, 9, C.amber);
    y -= 44;
  }

  // ---------- Listado agrupado ----------
  const ordenados = [...d.propietarios].sort((a, b) => {
    const o = { dos: 0, uno: 1, aldia: 2 } as const;
    return o[grupoDe(a)] - o[grupoDe(b)] || String(a.nombre).localeCompare(String(b.nombre), 'es', { numeric: true });
  });
  const grupos: Array<[Grupo, string, Rgb]> = [
    ['dos', `Deben 2 meses · ${r.dos}`, C.red],
    ['uno', `Deben 1 mes · ${r.uno}`, C.amber],
    ['aldia', `Al día · ${r.alDia}`, C.teal],
  ];

  const alto = 30;
  const colMes = [W - M - 268, W - M - 196, W - M - 124];
  const chip = (xc: number, yMid: number, estado: string, esActual: boolean) => {
    const t = pagado(estado) ? 'Pagó' : pend(estado) ? (esActual ? 'Por pagar' : 'Debe') : 'N/A';
    const [bg, fg] = pagado(estado) ? [C.tealBg, C.teal] : pend(estado) ? (esActual ? [C.greyBg, C.muted] : [C.redBg, C.red]) : [C.greyBg, C.muted];
    doc.roundRect(xc - 31, yMid - 8, 62, 16, 8, { fill: bg });
    doc.texto(xc, yMid - 3, t, S, 8.5, fg, 'centro');
  };
  const nuevaPagina = () => {
    pie();
    doc.nuevaPagina();
    fondoPagina();
    doc.texto(M, H - 34, doc.ajustar(`Estado de pagos · ${d.conjunto}`, S, 9, W - 2 * M), S, 9, C.muted);
    return H - 52;
  };
  const encabezadoTabla = (yy: number) => {
    doc.texto(M + 14, yy, 'PROPIETARIO', S, 7.5, C.muted);
    [lm2, lm1, lact].forEach((l, i) => doc.texto(colMes[i], yy, String(l).toUpperCase(), S, 7.5, C.muted, 'centro'));
    doc.texto(W - M - 14, yy, 'ESTADO', S, 7.5, C.muted, 'der');
    return yy - 10;
  };

  if (y < 170) y = nuevaPagina();
  for (const [g, titulo, col] of grupos) {
    const lista = ordenados.filter((p) => grupoDe(p) === g);
    if (!lista.length) continue;
    if (y < 120) y = nuevaPagina();
    doc.circulo(M + 5, y - 4, 5, col);
    doc.texto(M + 16, y - 8, titulo, B, 13, C.text);
    y = encabezadoTabla(y - 28);
    let i = 0;
    while (i < lista.length) {
      const cabe = Math.max(1, Math.floor((y - 46) / alto));
      const bloque = lista.slice(i, i + cabe);
      const h = alto * bloque.length;
      card(M, y - h, W - 2 * M, h);
      bloque.forEach((p, k) => {
        const t = y - k * alto, mid = t - alto / 2;
        if (k) doc.linea(M + 10, t, W - M - 10, t, C.line, 0.6);
        doc.texto(M + 14, mid + 1.5, doc.ajustar(String(p.nombre || '').toUpperCase(), B, 9.5, colMes[0] - 40 - M - 14), B, 9.5, C.text);
        doc.texto(M + 14, mid - 9, p.parcela ? `Dirección ${p.parcela}` : 'Sin dirección', R, 7.5, C.muted);
        chip(colMes[0], mid, p.m2, false);
        chip(colMes[1], mid, p.m1, false);
        chip(colMes[2], mid, p.actual, true);
        const n = mesesQueDebe(p);
        const [txt, bg, fg] = p.alDia ? ['Al día', C.tealBg, C.teal] : n >= 2 ? ['Debe 2 meses', C.redBg, C.red] : ['Debe 1 mes', C.amberBg, C.amber];
        pill(W - M - 12, mid, txt, bg, fg, 8.5);
      });
      i += bloque.length;
      y -= h;
      if (i < lista.length) { y = nuevaPagina(); y = encabezadoTabla(y); }
    }
    y -= 22;
  }

  if (y < 80) y = nuevaPagina();
  [
    `"Al día" = pagó ${lm2.toLowerCase()} y ${lm1.toLowerCase()}. ${capital(lact)} está en curso: "Por pagar" no es mora.`,
    '"N/A" = mes anterior al ingreso del propietario (no exigible).',
  ].forEach((t, i) => doc.texto(M, y - i * 12, doc.ajustar(t, R, 8, W - 2 * M), R, 8, C.muted));
  pie();
  return doc.toBuffer();
}

function m0(m: { pendientes: number; actual: boolean } | undefined) {
  return !!m && m.actual && m.pendientes > 0;
}
