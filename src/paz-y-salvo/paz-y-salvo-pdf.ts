import { ImagenPdf, PdfDoc, Rgb, hex } from '../payments/pdf/pdf-mini';
import { DMSANS_BOLD, DMSANS_REGULAR, DMSANS_SEMIBOLD } from '../payments/pdf/fuentes-pdf';
import { fechaLarga } from './paz-y-salvo.rules';

/**
 * PDF del paz y salvo (carta vertical, fondo blanco para imprimir). Sigue el
 * formato aprobado en el diseño «GoPase · Paz y salvo»: encabezado con la
 * marca del conjunto, título, texto de certificación, conceptos en $ 0,
 * fechas, firma de la administración y QR de verificación.
 */

export interface DatosPazYSalvoPdf {
  conjunto: string;
  nit?: string;
  direccion?: string;
  contacto?: string;
  logo?: ImagenPdf | null;
  /** Color principal de la marca (#RRGGBB); vacío = azul GoPase. */
  color?: string;
  numero: string;
  codigo: string;
  unidad: string;
  propietario: string;
  documento?: string;
  conceptos: Array<{ concepto: string; estado: string }>;
  expedido: string;
  vence: string;
  solicitadoPara?: string;
  firmante: { nombre: string; cargo: string; documento?: string };
  /** Firma dibujada en la app y su constancia («Firmado electrónicamente…»). */
  firma?: ImagenPdf | null;
  firmaConstancia?: string;
  sello?: ImagenPdf | null;
  /** Módulos del QR (true = negro). */
  qr: boolean[][];
  urlVerificacion: string;
}

const R = DMSANS_REGULAR, S = DMSANS_SEMIBOLD, B = DMSANS_BOLD;
const C = {
  texto: hex('#1F2937'), suave: hex('#4B5563'), tenue: hex('#6B7280'), linea: hex('#D1D5DB'), lineaSuave: hex('#E5E7EB'),
  fondoSuave: hex('#F3F4F6'), fondoAzul: hex('#EEF2FB'), verde: hex('#0E7C75'), blanco: hex('#FFFFFF'),
};

const colorValido = (c?: string) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c) : '#1E3A8A');

/** Iniciales para cuando el conjunto no ha subido logo. */
const iniciales = (s: string) =>
  String(s || '').replace(/conjunto|residencial|edificio|condominio/gi, ' ').split(/[^0-9A-Za-zÀ-ÿ]+/).filter((p) => p && !['de', 'del', 'la', 'las', 'el', 'los', 'y'].includes(p.toLowerCase())).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || 'GP';

export function pdfPazYSalvo(d: DatosPazYSalvoPdf): Buffer {
  const W = 612, H = 792;
  const P: Rgb = hex(colorValido(d.color));
  const doc = new PdfDoc({ ancho: W, alto: H, fuentes: [R, S, B], titulo: `Paz y salvo ${d.numero} · ${d.conjunto}` });

  // Marco doble.
  doc.roundRect(30, 30, W - 60, H - 60, 5, { stroke: P, grosor: 1.5 });
  doc.roundRect(35, 35, W - 70, H - 70, 3, { stroke: hex('#C7D2E3'), grosor: 0.75 });

  const L = 62, Rr = W - 62, ancho = Rr - L;
  let y = H - 62; // cursor: borde superior del siguiente bloque

  // ── Encabezado ──
  const logo = 52;
  if (d.logo) {
    doc.roundRect(L, y - logo, logo, logo, 8, { fill: C.fondoAzul });
    const k = Math.min((logo - 6) / d.logo.ancho, (logo - 6) / d.logo.alto);
    const w = d.logo.ancho * k, h = d.logo.alto * k;
    doc.imagen(d.logo, L + (logo - w) / 2, y - logo + (logo - h) / 2, w, h);
  } else {
    doc.roundRect(L, y - logo, logo, logo, 8, { fill: P });
    doc.texto(L + logo / 2, y - logo / 2 - 6, iniciales(d.conjunto), B, 17, C.blanco, 'centro');
  }
  const xt = L + logo + 14;
  const derecha = 120;
  const anchoTit = Rr - derecha - xt - 10;
  doc.texto(xt, y - 16, doc.ajustar(d.conjunto, B, 14, anchoTit), B, 14, P);
  const linea2 = ['Propiedad horizontal', d.nit ? `NIT ${d.nit}` : ''].filter(Boolean).join(' · ');
  doc.texto(xt, y - 31, doc.ajustar(linea2, R, 9.5, anchoTit), R, 9.5, C.suave);
  const linea3 = [d.direccion, d.contacto].filter(Boolean).join(' · ');
  if (linea3) doc.texto(xt, y - 44, doc.ajustar(linea3, R, 9.5, anchoTit), R, 9.5, C.suave);
  doc.texto(Rr, y - 14, 'CERTIFICADO N.º', S, 8, C.tenue, 'der');
  doc.texto(Rr, y - 30, d.numero, B, 12, C.texto, 'der');
  y -= logo + 12;
  doc.linea(L, y, Rr, y, C.linea, 0.75);
  y -= 16;

  // ── Título y sello ──
  doc.texto(L, y - 9, 'CERTIFICADO DE', S, 9, C.tenue);
  doc.texto(L, y - 42, 'Paz y salvo', B, 32, P);
  const sello = 'AL DÍA POR TODO CONCEPTO';
  const ws = doc.ancho_(sello, B, 9.5) + 34;
  doc.roundRect(Rr - ws, y - 44, ws, 26, 13, { stroke: C.verde, grosor: 1.5 });
  // Visto bueno dibujado con dos líneas.
  doc.linea(Rr - ws + 11, y - 31, Rr - ws + 15, y - 35.5, C.verde, 1.8);
  doc.linea(Rr - ws + 15, y - 35.5, Rr - ws + 22, y - 26.5, C.verde, 1.8);
  doc.texto(Rr - ws + 27, y - 34.5, sello, B, 9.5, C.verde);
  y -= 64;

  // ── Texto de certificación ──
  const doc_ = d.documento ? `, identificado con ${/^\d/.test(d.documento) ? 'documento n.º ' : ''}${d.documento}` : '';
  const parrafo =
    `La administración del ${d.conjunto} certifica que la unidad ${d.unidad}, cuyo propietario es ` +
    `${d.propietario}${doc_}, se encuentra a paz y salvo con la copropiedad por todo concepto ` +
    `a la fecha de expedición de este certificado.`;
  for (const l of doc.envolver(parrafo, R, 11.5, ancho, 5)) {
    doc.texto(L, y - 11, l, R, 11.5, C.texto);
    y -= 18;
  }
  y -= 10;

  // ── Datos de la unidad ──
  const datos: Array<[string, string]> = [['Unidad', d.unidad], ['Propietario', d.propietario]];
  if (d.documento) datos.push(['Documento', d.documento]);
  // Propietario con más espacio que unidad y documento.
  const pesos = datos.length === 3 ? [1, 2.1, 1.3] : [1, 2.4];
  const total = pesos.reduce((a, b) => a + b, 0);
  let x = L;
  datos.forEach(([k, v], i) => {
    const col = (ancho * pesos[i]) / total;
    doc.texto(x, y - 8, k.toUpperCase(), S, 7.5, C.tenue);
    doc.texto(x, y - 23, doc.ajustar(v, S, 11, col - 12), S, 11, C.texto);
    x += col;
  });
  y -= 40;

  // ── Conceptos ──
  const cx2 = L + ancho * 0.5, cx3 = Rr - 10;
  doc.rect(L, y - 22, ancho, 22, { fill: C.fondoAzul });
  doc.texto(L + 10, y - 14.5, 'CONCEPTO', B, 8, C.suave);
  doc.texto(cx2, y - 14.5, 'ESTADO', B, 8, C.suave);
  doc.texto(cx3, y - 14.5, 'SALDO PENDIENTE', B, 8, C.suave, 'der');
  y -= 22;
  doc.linea(L, y, Rr, y, hex('#9CA3AF'), 0.75);
  for (const f of d.conceptos) {
    doc.texto(L + 10, y - 16, doc.ajustar(f.concepto, R, 10.5, cx2 - L - 20), R, 10.5, C.texto);
    doc.texto(cx2, y - 16, doc.ajustar(f.estado, R, 10.5, cx3 - cx2 - 70), R, 10.5, C.texto);
    doc.texto(cx3, y - 16, '$ 0', R, 10.5, C.texto, 'der');
    y -= 25;
    doc.linea(L, y, Rr, y, C.lineaSuave, 0.75);
  }
  doc.linea(L, y, Rr, y, hex('#9CA3AF'), 0.75);
  doc.texto(L + 10, y - 18, 'Total adeudado', B, 11, C.texto);
  doc.texto(cx3, y - 18, '$ 0', B, 12, C.verde, 'der');
  y -= 36;

  // ── Fechas ──
  const cajas: Array<[string, string]> = [
    ['EXPEDIDO EL', fechaLarga(d.expedido)],
    ['VÁLIDO HASTA', fechaLarga(d.vence)],
    ['SOLICITADO PARA', d.solicitadoPara || 'Uso general'],
  ];
  const gap = 10, wc = (ancho - 2 * gap) / 3;
  cajas.forEach(([k, v], i) => {
    const x = L + i * (wc + gap);
    doc.roundRect(x, y - 40, wc, 40, 6, { fill: C.fondoSuave });
    doc.texto(x + 10, y - 14, k, B, 7.5, C.suave);
    doc.texto(x + 10, y - 30, doc.ajustar(v, S, 10.5, wc - 20), S, 10.5, C.texto);
  });
  y -= 56;

  // ── Nota ──
  const nota =
    'Se expide a solicitud del interesado, conforme a la Ley 675 de 2001. Refleja el estado de cuenta registrado ' +
    'en GoPase a la fecha de expedición. Documento generado electrónicamente: su autenticidad se verifica con el código QR.';
  for (const l of doc.envolver(nota, R, 9, ancho, 3)) {
    doc.texto(L, y - 9, l, R, 9, C.suave);
    y -= 13;
  }

  // ── Firma y QR (anclados abajo) ──
  const base = 92;
  const qrLado = 82;
  const qx = Rr - qrLado, qy = base + 14;
  const n = d.qr.length || 1;
  const m = qrLado / (n + 2); // margen de un módulo a cada lado
  doc.rect(qx, qy, qrLado, qrLado, { fill: C.blanco, stroke: C.linea, grosor: 0.75 });
  d.qr.forEach((fila, r) => fila.forEach((negro, c) => {
    if (negro) doc.rect(qx + m * (c + 1), qy + qrLado - m * (r + 2), m + 0.05, m + 0.05, { fill: C.texto });
  }));
  doc.texto(qx + qrLado / 2, base, `Código ${d.codigo}`, S, 8.5, C.suave, 'centro');

  const fx = L, fw = ancho - qrLado - 40;
  const anchoLinea = fw * 0.75;
  const encajar = (img: ImagenPdf, x: number, y: number, w: number, h: number, alinear: 'izq' | 'centro') => {
    const k = Math.min(w / img.ancho, h / img.alto);
    const iw = img.ancho * k, ih = img.alto * k;
    doc.imagen(img, alinear === 'centro' ? x + (w - iw) / 2 : x, y + (h - ih) / 2, iw, ih);
  };
  // Firma sobre la línea (un poco montada, como firmada a mano).
  if (d.firma) encajar(d.firma, fx + 6, base + 44, anchoLinea - 12, 54, 'izq');
  // Sello entre la firma y el QR.
  if (d.sello) encajar(d.sello, qx - 92, base + 14, 78, 78, 'centro');
  doc.linea(fx, base + 50, fx + anchoLinea, base + 50, C.texto, 0.9);
  doc.texto(fx, base + 34, doc.ajustar(d.firmante.nombre || 'Administración', B, 11, fw), B, 11, C.texto);
  const cargo = [d.firmante.cargo || 'Administración', d.firmante.documento ? `C.C. ${d.firmante.documento}` : ''].filter(Boolean).join(' · ');
  doc.texto(fx, base + 20, doc.ajustar(cargo, R, 9.5, fw), R, 9.5, C.suave);
  doc.texto(fx, base + 6, doc.ajustar(d.conjunto, R, 9.5, fw), R, 9.5, C.suave);
  if (d.firmaConstancia) doc.texto(fx, base - 8, doc.ajustar(d.firmaConstancia, R, 8, fw + 40), R, 8, C.tenue);

  // ── Pie ──
  doc.linea(L, 72, Rr, 72, C.lineaSuave, 0.75);
  doc.texto(L, 58, doc.ajustar(`Verifica este certificado en ${d.urlVerificacion}`, R, 8.5, ancho - 110), R, 8.5, C.tenue);
  doc.texto(Rr, 58, 'Generado con GoPase', S, 8.5, P, 'der');

  return doc.toBuffer();
}
