import { ImagenPdf, PdfDoc, Rgb, hex } from '../payments/pdf/pdf-mini';
import { DMSANS_BOLD, DMSANS_REGULAR, DMSANS_SEMIBOLD } from '../payments/pdf/fuentes-pdf';
import { fechaLarga } from '../paz-y-salvo/paz-y-salvo.rules';

/**
 * PDF del acuerdo de pago (carta vertical), según el diseño «GoPase · Acuerdo
 * de pago»: datos y tabla de pagos, cláusulas, cláusulas adicionales, firmas de
 * la administración y del propietario, y QR de verificación. Las páginas se
 * agregan solas si hay muchas cuotas o un texto largo.
 */

export interface DatosAcuerdoPdf {
  conjunto: string;
  nit?: string;
  direccion?: string;
  logo?: ImagenPdf | null;
  color?: string;
  numero: string;
  codigo: string;
  unidad: string;
  propietario: string;
  usuario: string;
  documento?: string;
  montoTotal: number;
  abono: number;
  cuotas: Array<{ n: number; fechaVencimiento: string; monto: number }>;
  diasGracia: number;
  meses: string[];
  condonacion?: number;
  clausulas: Array<{ titulo: string; texto: string }>;
  adicionales?: string;
  admin: { nombre: string; cargo: string; documento?: string; firma?: ImagenPdf | null; fecha?: string };
  propietarioFirma?: { firma?: ImagenPdf | null; fecha: string } | null;
  /** Acuerdos que no se firman en la app: aceptado en la app sin firma (antiguos) o firmado en papel. */
  aceptacion?: { medio: 'papel' | 'app'; fecha?: string } | null;
  qr: boolean[][];
  urlVerificacion: string;
  moneda?: (n: number) => string;
}

const R = DMSANS_REGULAR, S = DMSANS_SEMIBOLD, B = DMSANS_BOLD;
const C = {
  texto: hex('#1F2937'), suave: hex('#4B5563'), tenue: hex('#6B7280'), linea: hex('#D1D5DB'), lineaSuave: hex('#E5E7EB'),
  fondoSuave: hex('#F3F4F6'), fondoAzul: hex('#EEF2FB'), verde: hex('#0E7C75'), verdeFondo: hex('#EFFAF8'), ambar: hex('#92400E'),
  blanco: hex('#FFFFFF'), gris: hex('#9CA3AF'),
};
const pesos = (n: number) => `$ ${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;
const fechaCorta = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || '');
};
const masDias = (iso: string, dias: number) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + dias)).toISOString().slice(0, 10);
};
const fechaHora = (iso: string) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const f = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return `${fechaLarga(dia)}, ${f}`;
};
const iniciales = (s: string) =>
  String(s || '').replace(/conjunto|residencial|edificio|condominio/gi, ' ').split(/[^0-9A-Za-zÀ-ÿ]+/)
    .filter((p) => p && !['de', 'del', 'la', 'las', 'el', 'los', 'y'].includes(p.toLowerCase())).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || 'GP';

export function pdfAcuerdo(d: DatosAcuerdoPdf): Buffer {
  const W = 612, H = 792;
  const P: Rgb = hex(/^#[0-9a-f]{6}$/i.test(String(d.color || '')) ? String(d.color) : '#1E3A8A');
  const doc = new PdfDoc({ ancho: W, alto: H, fuentes: [R, S, B], titulo: `Acuerdo de pago ${d.numero} · ${d.conjunto}` });
  const L = 62, Rr = W - 62, ancho = Rr - L, ABAJO = 76;
  const firmado = !!d.propietarioFirma?.fecha;
  const aceptado = firmado || !!d.aceptacion;
  const num = d.numero ? ` ${d.numero}` : '';
  let y = 0;

  const marco = () => {
    doc.roundRect(30, 30, W - 60, H - 60, 5, { stroke: P, grosor: 1.5 });
    doc.roundRect(35, 35, W - 70, H - 70, 3, { stroke: hex('#C7D2E3'), grosor: 0.75 });
    doc.linea(L, 66, Rr, 66, C.lineaSuave, 0.75);
    doc.texto(L, 54, `Acuerdo${num} · verifica con el código ${d.codigo}`, R, 8, C.tenue);
    doc.texto(Rr, 54, `Página ${doc.numeroPagina}`, S, 8, P, 'der');
  };
  const nuevaPagina = () => {
    doc.nuevaPagina();
    marco();
    y = H - 62;
    doc.texto(L, y - 10, doc.ajustar(`Acuerdo de pago${num} · ${d.conjunto}`, B, 10, ancho), B, 10, P);
    y -= 26;
  };
  const asegurar = (alto: number) => { if (y - alto < ABAJO) nuevaPagina(); };

  // ── Página 1: encabezado ──
  marco();
  y = H - 62;
  const lado = 50;
  if (d.logo) {
    doc.roundRect(L, y - lado, lado, lado, 8, { fill: C.fondoAzul });
    const k = Math.min((lado - 6) / d.logo.ancho, (lado - 6) / d.logo.alto);
    doc.imagen(d.logo, L + (lado - d.logo.ancho * k) / 2, y - lado + (lado - d.logo.alto * k) / 2, d.logo.ancho * k, d.logo.alto * k);
  } else {
    doc.roundRect(L, y - lado, lado, lado, 8, { fill: P });
    doc.texto(L + lado / 2, y - lado / 2 - 6, iniciales(d.conjunto), B, 16, C.blanco, 'centro');
  }
  const xt = L + lado + 14, anchoTit = ancho - lado - 14 - 120;
  doc.texto(xt, y - 18, doc.ajustar(d.conjunto, B, 13.5, anchoTit), B, 13.5, P);
  doc.texto(xt, y - 33, doc.ajustar(['Propiedad horizontal', d.nit ? `NIT ${d.nit}` : '', d.direccion || ''].filter(Boolean).join(' · '), R, 9, anchoTit), R, 9, C.suave);
  doc.texto(Rr, y - 14, 'ACUERDO N.º', S, 8, C.tenue, 'der');
  doc.texto(Rr, y - 30, d.numero || '—', B, 12, C.texto, 'der');
  y -= lado + 10;
  doc.linea(L, y, Rr, y, C.linea, 0.75);
  y -= 14;

  doc.texto(L, y - 9, 'DOCUMENTO DE', S, 9, C.tenue);
  doc.texto(L, y - 38, 'Acuerdo de pago', B, 28, P);
  const sello = firmado ? 'FIRMADO POR AMBAS PARTES'
    : d.aceptacion?.medio === 'papel' ? 'FIRMADO EN PAPEL'
      : d.aceptacion ? 'ACEPTADO POR EL PROPIETARIO' : 'PENDIENTE DE FIRMA DEL PROPIETARIO';
  const colorSello = aceptado ? C.verde : C.ambar;
  const ws = doc.ancho_(sello, B, 8.5) + 24;
  doc.roundRect(Rr - ws, y - 40, ws, 22, 11, { stroke: colorSello, grosor: 1.3 });
  doc.texto(Rr - ws / 2, y - 32, sello, B, 8.5, colorSello, 'centro');
  y -= 56;

  const parrafo = (texto: string, f = R, size = 10.5, interlinea = 15.5, color = C.texto, x = L, w = ancho) => {
    for (const l of doc.envolver(texto, f, size, w, 40)) {
      asegurar(interlinea);
      doc.texto(x, y - size, l, f, size, color);
      y -= interlinea;
    }
  };

  const docProp = d.documento ? `, identificado con ${/^\d/.test(d.documento) ? 'documento n.º ' : ''}${d.documento}` : '';
  parrafo(
    `Entre el ${d.conjunto}, representado por ${d.admin.nombre || 'su administración'}${d.admin.cargo ? ` en calidad de ${d.admin.cargo.toLowerCase()}` : ''}, ` +
    `en adelante «la administración», y ${d.propietario}${docProp}, propietario de la unidad ${d.unidad}, en adelante «el propietario», ` +
    'se celebra el presente acuerdo de pago, que se rige por las cláusulas siguientes.',
  );
  y -= 8;

  // Resumen en cuatro cajas.
  const cajas: Array<[string, string]> = [
    ['DEUDA RECONOCIDA', pesos(d.montoTotal)],
    ['ABONO INICIAL', d.abono > 0 ? pesos(d.abono) : 'Sin abono'],
    ['CUOTAS', d.cuotas.length ? `${d.cuotas.length} de ${pesos(d.cuotas[0].monto)}` : '—'],
    ['DÍAS DE GRACIA', `${d.diasGracia} días`],
  ];
  const gap = 8, wc = (ancho - 3 * gap) / 4;
  cajas.forEach(([k, v], i) => {
    const x = L + i * (wc + gap);
    doc.roundRect(x, y - 38, wc, 38, 6, { fill: C.fondoSuave });
    doc.texto(x + 9, y - 13, k, B, 7, C.suave);
    doc.texto(x + 9, y - 29, doc.ajustar(v, B, 11, wc - 18), B, 11, C.texto);
  });
  y -= 52;

  if (d.meses.length) {
    doc.texto(L, y - 9, 'MESES QUE CUBRE EL ACUERDO', B, 8.5, C.suave);
    y -= 14;
    parrafo(`Cuotas ordinarias de administración de ${d.meses.join(', ')}. Mientras el acuerdo se cumpla, estos meses no cuentan como mora.`, R, 10, 14.5);
    y -= 6;
  }

  // Tabla de pagos.
  const c2 = L + ancho * 0.3, c3 = L + ancho * 0.56, c4 = Rr - 10;
  const cabecera = () => {
    doc.rect(L, y - 20, ancho, 20, { fill: C.fondoAzul });
    doc.texto(L + 10, y - 13.5, 'PAGO', B, 7.5, C.suave);
    doc.texto(c2, y - 13.5, 'FECHA LÍMITE', B, 7.5, C.suave);
    doc.texto(c3, y - 13.5, 'CON GRACIA HASTA', B, 7.5, C.suave);
    doc.texto(c4, y - 13.5, 'VALOR', B, 7.5, C.suave, 'der');
    y -= 20;
    doc.linea(L, y, Rr, y, C.gris, 0.75);
  };
  asegurar(20 + 22 * 2);
  cabecera();
  const fila = (a: string, b: string, c: string, v: string, negrita = false) => {
    if (y - 22 < ABAJO) { nuevaPagina(); cabecera(); }
    doc.texto(L + 10, y - 14.5, a, negrita ? S : R, 10, C.texto);
    doc.texto(c2, y - 14.5, b, R, 10, C.texto);
    doc.texto(c3, y - 14.5, c, R, 10, C.texto);
    doc.texto(c4, y - 14.5, v, R, 10, C.texto, 'der');
    y -= 22;
    doc.linea(L, y, Rr, y, C.lineaSuave, 0.75);
  };
  if (d.abono > 0) fila('Abono inicial', 'Al aceptar', '—', pesos(d.abono), true);
  for (const c of d.cuotas) fila(`Cuota ${c.n}`, fechaCorta(c.fechaVencimiento), fechaCorta(masDias(c.fechaVencimiento, d.diasGracia)), pesos(c.monto));
  asegurar(26);
  doc.texto(L + 10, y - 16, 'Total del acuerdo', B, 10.5, C.texto);
  doc.texto(c4, y - 16, pesos(d.montoTotal), B, 11, P, 'der');
  y -= 30;

  if (d.condonacion && d.condonacion > 0) {
    const lineas = doc.envolver(`Beneficio por cumplimiento: si el propietario paga todas las cuotas a tiempo, se condonan ${pesos(d.condonacion)} de intereses de mora. Si incumple, el beneficio se pierde.`, R, 10, ancho - 24, 4);
    const alto = 16 + lineas.length * 14;
    asegurar(alto + 10);
    doc.roundRect(L, y - alto, ancho, alto, 6, { fill: C.verdeFondo, stroke: hex('#A7D8D3'), grosor: 0.75 });
    lineas.forEach((l, i) => doc.texto(L + 12, y - 18 - i * 14, l, i === 0 ? S : R, 10, hex('#134E4A')));
    y -= alto + 12;
  }

  // ── Cláusulas ──
  asegurar(60);
  doc.texto(L, y - 13, 'Cláusulas', B, 14, C.texto);
  y -= 24;
  d.clausulas.forEach((c, i) => {
    const pref = `${i + 1}. ${c.titulo ? `${c.titulo}. ` : ''}`;
    const lineas = doc.envolver(pref + c.texto, R, 9.5, ancho - 6, 20);
    asegurar(lineas.length * 13.5 + 4);
    lineas.forEach((l, j) => {
      // El número y el título en negrita en la primera línea.
      if (j === 0 && l.startsWith(pref.trim())) {
        doc.texto(L, y - 9.5, pref, S, 9.5, C.texto);
        doc.texto(L + doc.ancho_(pref, S, 9.5), y - 9.5, l.slice(pref.length), R, 9.5, C.texto);
      } else {
        doc.texto(L, y - 9.5, l, R, 9.5, C.texto);
      }
      y -= 13.5;
    });
    y -= 4;
  });

  if (d.adicionales) {
    const lineas = doc.envolver(d.adicionales, R, 9.5, ancho - 24, 30);
    const alto = 26 + lineas.length * 13.5;
    asegurar(alto + 8);
    doc.roundRect(L, y - alto, ancho, alto, 6, { stroke: C.gris, grosor: 0.75 });
    doc.texto(L + 12, y - 15, 'CLÁUSULAS ADICIONALES', B, 7.5, C.suave);
    lineas.forEach((l, i) => doc.texto(L + 12, y - 29 - i * 13.5, l, R, 9.5, C.texto));
    y -= alto + 10;
  }

  // ── Firmas ──
  asegurar(190);
  y -= 6;
  const wcol = (ancho - 28) / 2;
  const firma = (x: number, titulo: string, img: ImagenPdf | null | undefined, nombre: string, sub: string, constancia: string) => {
    doc.texto(x, y - 8, titulo, B, 7.5, C.tenue);
    if (img) {
      const k = Math.min((wcol - 10) / img.ancho, 46 / img.alto);
      doc.imagen(img, x + 4, y - 64 + (46 - img.alto * k) / 2 + 4, img.ancho * k, img.alto * k);
    }
    doc.linea(x, y - 64, x + wcol, y - 64, C.texto, 0.9);
    doc.texto(x, y - 80, doc.ajustar(nombre, B, 10.5, wcol), B, 10.5, C.texto);
    doc.texto(x, y - 93, doc.ajustar(sub, R, 9, wcol), R, 9, C.suave);
    doc.envolver(constancia, R, 8, wcol, 4).forEach((l, i) => doc.texto(x, y - 107 - i * 11, l, R, 8, C.suave));
  };
  firma(
    L, 'POR LA ADMINISTRACIÓN', d.admin.firma, d.admin.nombre || 'Administración',
    [d.admin.cargo, d.admin.documento ? `C.C. ${d.admin.documento}` : ''].filter(Boolean).join(' · '),
    d.admin.firma && d.admin.fecha ? `Firmado electrónicamente en GoPase por ${d.admin.nombre} el ${fechaLarga(d.admin.fecha.slice(0, 10))}.` : 'Sin firma registrada en GoPase.',
  );
  firma(
    L + wcol + 28, 'EL PROPIETARIO', d.propietarioFirma?.firma, d.propietario,
    ['Propietario', d.unidad, d.documento || ''].filter(Boolean).join(' · '),
    firmado
      ? `Leyó y aceptó las condiciones, y firmó electrónicamente en GoPase desde su cuenta @${d.usuario} el ${fechaHora(d.propietarioFirma!.fecha)}.`
      : d.aceptacion?.medio === 'papel'
        ? 'Firmó el acuerdo en papel; la administración guarda el soporte.'
        : d.aceptacion
          ? `Aceptó el acuerdo en GoPase desde su cuenta @${d.usuario}${d.aceptacion.fecha ? ` el ${fechaHora(d.aceptacion.fecha)}` : ''}.`
          : 'Pendiente: el propietario firma en GoPase al aceptar el acuerdo.',
  );
  y -= 150;

  // ── Verificación ──
  asegurar(96);
  const q = 72;
  doc.roundRect(L, y - q - 16, ancho, q + 16, 6, { fill: C.fondoSuave });
  const qx = L + 8, qy = y - q - 8;
  doc.rect(qx, qy, q, q, { fill: C.blanco });
  const n = d.qr.length || 1, m = q / (n + 2);
  d.qr.forEach((f, r) => f.forEach((negro, c) => { if (negro) doc.rect(qx + m * (c + 1), qy + q - m * (r + 2), m + 0.05, m + 0.05, { fill: C.texto }); }));
  doc.texto(qx + q + 14, y - 26, 'Verifica este acuerdo', B, 10.5, C.texto);
  doc.envolver(`Escanea el código o entra a ${d.urlVerificacion}. Código ${d.codigo}. Verás si el acuerdo es auténtico, si está activo y si ya lo firmaron.`, R, 9, ancho - q - 40, 3)
    .forEach((l, i) => doc.texto(qx + q + 14, y - 41 - i * 12.5, l, R, 9, C.suave));

  return doc.toBuffer();
}
