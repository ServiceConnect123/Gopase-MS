import { PdfDoc, Rgb, hex } from './pdf-mini';
import { B, C, R, S, dinero } from './aportes-pdf';

/**
 * PDF "Informe del mes" (ingresos y gastos de un mes), en el estilo de la app:
 * resumen con indicadores, ingresos vs. gastos, de dónde vino el dinero y en
 * qué se gastó; luego el detalle (ingresos en dos columnas, gastos con su
 * descripción completa).
 */

export interface DatosInformeMes {
  conjunto: string;
  /** "Noviembre 2026" */
  periodo: string;
  generadoEl: string;
  /** Pagos de cuotas y recaudos del mes. */
  /** fondo = tipo de recaudo (vacío = Administración). */
  ingresos: Array<{ nombre: string; concepto: string; valor: number; fondo?: string }>;
  ingresosExtra: Array<{ descripcion: string; fecha: string; monto: number }>;
  gastos: Array<{ descripcion: string; fecha: string; monto: number; categoria?: string }>;
}

const PALETA: Rgb[] = [hex('#5EEAD4'), hex('#818CF8'), hex('#F472B6'), hex('#FBBF24'), hex('#60A5FA'), hex('#A3E635'), hex('#FB923C'), hex('#94A3B8')];

/** Agrupa montos por clave y deja los `max-1` mayores + "Otros". */
export function topConOtros(items: Array<[string, number]>, max: number): Array<[string, number]> {
  const mapa = new Map<string, number>();
  for (const [k, v] of items) mapa.set(k, (mapa.get(k) || 0) + (Number(v) || 0));
  const orden = [...mapa.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (orden.length <= max) return orden;
  const top = orden.slice(0, max - 1);
  return [...top, ['Otros', orden.slice(max - 1).reduce((s, [, v]) => s + v, 0)]];
}

const fondoDe = (i: { fondo?: string }) => String(i.fondo || '').trim() || 'Administración';

export function resumenMes(d: DatosInformeMes) {
  const totalCuotas = d.ingresos.reduce((s, i) => s + (Number(i.valor) || 0), 0);
  const totalExtra = d.ingresosExtra.reduce((s, i) => s + (Number(i.monto) || 0), 0);
  const ingresos = totalCuotas + totalExtra;
  const gastos = d.gastos.reduce((s, g) => s + (Number(g.monto) || 0), 0);
  const origen = topConOtros(
    [...d.ingresos.map((i) => [fondoDe(i), Number(i.valor) || 0] as [string, number]), ...(totalExtra ? [['Ingresos extra', totalExtra] as [string, number]] : [])],
    5,
  );
  const conCategoria = d.gastos.some((g) => String(g.categoria || '').trim());
  const destino = topConOtros(d.gastos.map((g) => [String((conCategoria ? g.categoria : g.descripcion) || 'Sin categoría').trim(), Number(g.monto) || 0] as [string, number]), 7);
  return { ingresos, gastos, balance: ingresos - gastos, totalCuotas, totalExtra, origen, destino, conCategoria };
}

export function pdfInformeMes(d: DatosInformeMes): Buffer {
  const W = 612, H = 792, M = 40;
  const doc = new PdfDoc({ ancho: W, alto: H, fuentes: [R, S, B], titulo: `${d.periodo} · Ingresos y gastos · ${d.conjunto}` });
  const r = resumenMes(d);
  const fondoPagina = () => doc.rect(0, 0, W, H, { fill: C.bg });
  const pie = () => {
    doc.texto(M, 22, `Generado por GoPase el ${d.generadoEl} · ${d.conjunto}`, R, 8, C.muted);
    doc.texto(W - M, 22, `Página ${doc.numeroPagina}`, R, 8, C.muted, 'der');
  };
  const card = (x: number, y: number, w: number, h: number) => doc.roundRect(x, y, w, h, 10, { fill: C.card, stroke: C.line });
  const nuevaPagina = () => {
    pie();
    doc.nuevaPagina();
    fondoPagina();
    doc.texto(M, H - 34, doc.ajustar(`${d.periodo} · Ingresos y gastos · ${d.conjunto}`, S, 9, W - 2 * M), S, 9, C.muted);
    return H - 56;
  };

  // ---------- Página 1: resumen ----------
  fondoPagina();
  doc.roundRect(M, H - 62, 26, 26, 7, { fill: C.accent });
  doc.texto(M + 13, H - 53.5, 'G', B, 13, C.text, 'centro');
  doc.texto(M + 34, H - 47, 'GoPase', B, 12, C.text);
  doc.texto(M + 34, H - 59, doc.ajustar(d.conjunto, R, 9, 300), R, 9, C.muted);
  doc.texto(W - M, H - 47, `Generado el ${d.generadoEl}`, R, 9, C.muted, 'der');

  doc.texto(M, H - 98, 'INFORME DEL MES · INGRESOS Y GASTOS', S, 9, C.muted);
  doc.texto(M, H - 124, d.periodo, B, 26, C.text);
  doc.texto(M, H - 140, `${d.ingresos.length + d.ingresosExtra.length} ingresos · ${d.gastos.length} gastos`, R, 10, C.muted);

  // Indicadores
  const top = H - 158, kh = 78, gap = 10, kw = (W - 2 * M - 2 * gap) / 3;
  const positivo = r.balance >= 0;
  const kpis: Array<[string, string, string, Rgb]> = [
    ['Ingresos', dinero(r.ingresos), `${d.ingresos.length} pagos${r.totalExtra ? ` + ${dinero(r.totalExtra)} extra` : ''}`, C.teal],
    ['Gastos', dinero(r.gastos), `${d.gastos.length} gastos`, C.red],
    ['Balance del mes', dinero(r.balance), positivo ? 'Superávit: entró más de lo que salió' : 'Déficit: salió más de lo que entró', positivo ? C.teal : C.red],
  ];
  kpis.forEach(([lab, val, nota, col], i) => {
    const x = M + i * (kw + gap);
    card(x, top - kh, kw, kh);
    doc.circulo(x + 17, top - 20, 4, col);
    doc.texto(x + 27, top - 23, lab, R, 9.5, C.muted);
    doc.texto(x + 14, top - 52, doc.ajustar(val, B, 21, kw - 24), B, 21, i === 2 ? col : C.text);
    doc.texto(x + 14, top - 68, doc.ajustar(nota, R, 8.5, kw - 24), R, 8.5, C.muted);
  });

  // Ingresos vs gastos
  let y = top - kh - 12;
  const vh = 92;
  card(M, y - vh, W - 2 * M, vh);
  doc.texto(M + 14, y - 22, 'Ingresos vs. gastos', B, 12, C.text);
  const maxV = Math.max(r.ingresos, r.gastos, 1);
  const bx = M + 80, bw = W - M - 110 - bx;
  ([['Ingresos', r.ingresos, C.teal], ['Gastos', r.gastos, C.red]] as Array<[string, number, Rgb]>).forEach(([lab, v, col], i) => {
    const yy = y - 46 - i * 24;
    doc.texto(M + 14, yy - 3, lab, S, 10, C.text);
    doc.roundRect(bx, yy - 6, bw, 12, 6, { fill: C.line });
    if (v > 0) doc.roundRect(bx, yy - 6, Math.max(12, (bw * v) / maxV), 12, 6, { fill: col });
    doc.texto(W - M - 14, yy - 3, dinero(v), B, 10, C.text, 'der');
  });
  y -= vh + 12;

  // De dónde vino / en qué se gastó
  const ph = 210, pw = (W - 2 * M - gap) / 2;
  const panel = (x: number, titulo: string, sub: string, datos: Array<[string, number]>, total: number, dona: boolean) => {
    card(x, y - ph, pw, ph);
    doc.texto(x + 14, y - 22, titulo, B, 12, C.text);
    doc.texto(x + 14, y - 36, doc.ajustar(sub, R, 8.5, pw - 28), R, 8.5, C.muted);
    if (!datos.length) { doc.texto(x + 14, y - 60, 'Sin movimientos.', R, 9, C.muted); return; }
    if (dona) {
      const cx = x + 62, cy = y - 112;
      doc.dona(cx, cy, 46, 31, datos.map(([, v], i) => [v, PALETA[i % PALETA.length]]), C.line);
      datos.forEach(([k, v], i) => {
        const ly = y - 62 - i * 26;
        doc.circulo(x + 124, ly + 3, 3.5, PALETA[i % PALETA.length]);
        doc.texto(x + 132, ly, doc.ajustar(k, S, 9, pw - 146), S, 9, C.text);
        doc.texto(x + 132, ly - 11, `${dinero(v)} · ${total ? Math.round((v * 100) / total) : 0}%`, R, 8, C.muted);
      });
    } else {
      const maxG = Math.max(...datos.map(([, v]) => v), 1);
      datos.forEach(([k, v], i) => {
        const ly = y - 58 - i * 21.5;
        doc.texto(x + 14, ly, doc.ajustar(k, R, 8.5, pw - 110), R, 8.5, C.text);
        doc.texto(x + pw - 14, ly, dinero(v), S, 8.5, C.text, 'der');
        doc.roundRect(x + 14, ly - 9, pw - 28, 5, 2.5, { fill: C.line });
        doc.roundRect(x + 14, ly - 9, Math.max(5, ((pw - 28) * v) / maxG), 5, 2.5, { fill: C.red });
      });
    }
  };
  panel(M, 'De dónde vino el dinero', 'Ingresos del mes por concepto.', r.origen, r.ingresos, true);
  panel(M + pw + gap, 'En qué se gastó', r.conCategoria ? 'Gastos del mes por categoría.' : 'Gastos más grandes del mes.', r.destino, r.gastos, false);
  y -= ph + 22;

  // ---------- Ingresos (dos columnas compactas) ----------
  const seccion = (titulo: string, total: number, col: Rgb) => {
    if (y < 120) y = nuevaPagina();
    doc.circulo(M + 5, y - 4, 5, col);
    doc.texto(M + 16, y - 8, titulo, B, 13, C.text);
    doc.texto(W - M, y - 8, dinero(total), B, 13, C.text, 'der');
    y -= 24;
  };
  seccion(`Ingresos · ${d.ingresos.length + d.ingresosExtra.length}`, r.ingresos, C.teal);
  const filasIng: Array<[string, string, number]> = [
    // El concepto solo se muestra si no es la cuota de administración (evita repetirlo en cada fila).
    ...d.ingresos.map((i) => [String(i.nombre || '').toUpperCase(), fondoDe(i) === 'Administración' ? '' : i.concepto || fondoDe(i), Number(i.valor) || 0] as [string, string, number]),
    ...d.ingresosExtra.map((e) => [e.descripcion || 'Ingreso extra', `Ingreso extra · ${e.fecha}`, Number(e.monto) || 0] as [string, string, number]),
  ];
  const alto = 26, cw = (W - 2 * M - gap) / 2;
  let i = 0;
  if (!filasIng.length) { doc.texto(M, y - 6, 'Sin ingresos este mes.', R, 9, C.muted); y -= 24; }
  while (i < filasIng.length) {
    const porCol = Math.max(1, Math.floor((y - 46) / alto));
    const bloque = filasIng.slice(i, i + porCol * 2);
    const izq = bloque.slice(0, Math.ceil(bloque.length / 2)), der = bloque.slice(Math.ceil(bloque.length / 2));
    [izq, der].forEach((col, c) => {
      if (!col.length) return;
      const x = M + c * (cw + gap), h = col.length * alto;
      card(x, y - h, cw, h);
      col.forEach(([nom, sub, v], k) => {
        const t = y - k * alto;
        if (k) doc.linea(x + 8, t, x + cw - 8, t, C.line, 0.6);
        if (sub) {
          doc.texto(x + 12, t - 11, doc.ajustar(nom, S, 8.5, cw - 100), S, 8.5, C.text);
          doc.texto(x + 12, t - 20.5, doc.ajustar(sub, R, 7, cw - 100), R, 7, C.muted);
        } else {
          doc.texto(x + 12, t - 16, doc.ajustar(nom, S, 8.5, cw - 100), S, 8.5, C.text);
        }
        doc.texto(x + cw - 12, t - 16, dinero(v), B, 9, C.text, 'der');
      });
    });
    i += bloque.length;
    y -= Math.ceil(bloque.length / 2) * alto;
    if (i < filasIng.length) y = nuevaPagina();
  }
  y -= 24;

  // ---------- Gastos (descripción completa) ----------
  seccion(`Gastos · ${d.gastos.length}`, r.gastos, C.red);
  if (!d.gastos.length) doc.texto(M, y - 6, 'Sin gastos este mes.', R, 9, C.muted);
  const gastos = [...d.gastos].sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
  let g = 0;
  while (g < gastos.length) {
    // Arma un bloque que quepa en la página.
    const filas: Array<{ lineas: string[]; sub: string; monto: number; h: number }> = [];
    let usado = 0;
    while (g < gastos.length) {
      const e = gastos[g];
      const lineas = doc.envolver(e.descripcion || 'Gasto', S, 9, W - 2 * M - 130, 3);
      const h = 14 + lineas.length * 11 + 10;
      if (filas.length && y - usado - h < 46) break;
      filas.push({ lineas, sub: [e.fecha, e.categoria].filter(Boolean).join(' · '), monto: Number(e.monto) || 0, h });
      usado += h;
      g++;
    }
    card(M, y - usado, W - 2 * M, usado);
    let t = y;
    filas.forEach((f, k) => {
      if (k) doc.linea(M + 10, t, W - M - 10, t, C.line, 0.6);
      f.lineas.forEach((l, li) => doc.texto(M + 14, t - 15 - li * 11, l, S, 9, C.text));
      doc.texto(M + 14, t - 15 - f.lineas.length * 11, f.sub, R, 7.5, C.muted);
      doc.texto(W - M - 14, t - 18, dinero(f.monto), B, 10, C.text, 'der');
      t -= f.h;
    });
    y -= usado;
    if (g < gastos.length) y = nuevaPagina();
  }
  y -= 18;

  // Balance final
  if (y < 80) y = nuevaPagina();
  doc.roundRect(M, y - 40, W - 2 * M, 40, 10, { fill: positivo ? C.tealBg : C.redBg });
  doc.texto(M + 16, y - 24, `Balance de ${d.periodo.toLowerCase()}`, B, 12, positivo ? C.teal : C.red);
  doc.texto(W - M - 16, y - 24, `${dinero(r.ingresos)} - ${dinero(r.gastos)} = ${dinero(r.balance)}`, B, 12, positivo ? C.teal : C.red, 'der');

  pie();
  return doc.toBuffer();
}
