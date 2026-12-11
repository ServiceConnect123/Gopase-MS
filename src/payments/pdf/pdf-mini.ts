import { deflateSync } from 'zlib';
import { FuentePdf } from './fuentes-pdf';

/**
 * Generador mínimo de PDF vectorial (sin dependencias): páginas con
 * rectángulos, rectángulos redondeados, círculos, líneas y texto en fuentes
 * TrueType incrustadas (codificación WinAnsi / cp1252, suficiente para español).
 * Coordenadas en puntos, origen abajo a la izquierda (como en PDF).
 */

export type Rgb = [number, number, number];

export function hex(h: string): Rgb {
  const s = h.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as Rgb;
}

const n = (v: number) => (Math.round(v * 100) / 100).toString();

/** Unicode → byte WinAnsi (cp1252). Lo que no existe queda como '?'. */
const CP1252_EXTRA: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
export function aWinAnsi(texto: string): number[] {
  const out: number[] = [];
  for (const ch of String(texto ?? '').normalize('NFC')) {
    const cp = ch.codePointAt(0) || 63;
    if ((cp >= 32 && cp <= 126) || (cp >= 0xa0 && cp <= 0xff)) out.push(cp);
    else if (CP1252_EXTRA[cp]) out.push(CP1252_EXTRA[cp]);
    else if (cp === 9 || cp === 10 || cp === 13) out.push(32);
    else out.push(63);
  }
  return out;
}

/** Imagen ya decodificada: píxeles RGB (3 bytes) y, si tiene, alfa (1 byte). */
export interface ImagenPdf {
  ancho: number;
  alto: number;
  rgb: Buffer;
  alfa?: Buffer | null;
}

export class PdfDoc {
  readonly ancho: number;
  readonly alto: number;
  private paginas: string[][] = [];
  private actual: string[] = [];
  private fuentes: FuentePdf[];
  private titulo: string;
  private imagenes: ImagenPdf[] = [];

  constructor(opts: { ancho: number; alto: number; fuentes: FuentePdf[]; titulo?: string }) {
    this.ancho = opts.ancho;
    this.alto = opts.alto;
    this.fuentes = opts.fuentes;
    this.titulo = opts.titulo || '';
    this.paginas.push(this.actual);
  }

  nuevaPagina(): void {
    this.actual = [];
    this.paginas.push(this.actual);
  }

  get numeroPagina(): number {
    return this.paginas.length;
  }

  private idx(f: FuentePdf): number {
    const i = this.fuentes.indexOf(f);
    if (i < 0) throw new Error('Fuente no registrada en el PDF');
    return i;
  }

  ancho_(texto: string, f: FuentePdf, size: number): number {
    return aWinAnsi(texto).reduce((s, b) => s + (b >= 32 ? f.widths[b - 32] : 0), 0) * size / 1000;
  }

  /** Parte el texto en líneas que caben en maxAncho (máximo maxLineas; la última se recorta con "…"). */
  envolver(texto: string, f: FuentePdf, size: number, maxAncho: number, maxLineas = 3): string[] {
    const palabras = String(texto ?? '').replace(/\s+/g, ' ').trim().split(' ');
    const lineas: string[] = [];
    let actual = '';
    for (const p of palabras) {
      const prueba = actual ? `${actual} ${p}` : p;
      if (this.ancho_(prueba, f, size) <= maxAncho || !actual) actual = prueba;
      else { lineas.push(actual); actual = p; }
    }
    if (actual) lineas.push(actual);
    if (lineas.length > maxLineas) {
      const corte = lineas.slice(0, maxLineas);
      corte[maxLineas - 1] = this.ajustar(lineas.slice(maxLineas - 1).join(' '), f, size, maxAncho);
      return corte;
    }
    return lineas.map((l) => this.ajustar(l, f, size, maxAncho));
  }

  /** Recorta el texto con "…" si no cabe en maxAncho. */
  ajustar(texto: string, f: FuentePdf, size: number, maxAncho: number): string {
    if (this.ancho_(texto, f, size) <= maxAncho) return texto;
    let t = texto;
    while (t.length > 1 && this.ancho_(t + '…', f, size) > maxAncho) t = t.slice(0, -1);
    return t.trimEnd() + '…';
  }

  private relleno(c: Rgb) { this.actual.push(`${n(c[0])} ${n(c[1])} ${n(c[2])} rg`); }
  private trazo(c: Rgb, grosor: number) { this.actual.push(`${n(c[0])} ${n(c[1])} ${n(c[2])} RG ${n(grosor)} w`); }

  rect(x: number, y: number, w: number, h: number, o: { fill?: Rgb; stroke?: Rgb; grosor?: number }) {
    if (o.fill) this.relleno(o.fill);
    if (o.stroke) this.trazo(o.stroke, o.grosor ?? 0.8);
    this.actual.push(`${n(x)} ${n(y)} ${n(w)} ${n(h)} re ${o.fill && o.stroke ? 'B' : o.fill ? 'f' : 'S'}`);
  }

  roundRect(x: number, y: number, w: number, h: number, r: number, o: { fill?: Rgb; stroke?: Rgb; grosor?: number }) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    const k = 0.5523 * r;
    if (o.fill) this.relleno(o.fill);
    if (o.stroke) this.trazo(o.stroke, o.grosor ?? 0.8);
    const p = [
      `${n(x + r)} ${n(y)} m`,
      `${n(x + w - r)} ${n(y)} l`,
      `${n(x + w - r + k)} ${n(y)} ${n(x + w)} ${n(y + r - k)} ${n(x + w)} ${n(y + r)} c`,
      `${n(x + w)} ${n(y + h - r)} l`,
      `${n(x + w)} ${n(y + h - r + k)} ${n(x + w - r + k)} ${n(y + h)} ${n(x + w - r)} ${n(y + h)} c`,
      `${n(x + r)} ${n(y + h)} l`,
      `${n(x + r - k)} ${n(y + h)} ${n(x)} ${n(y + h - r + k)} ${n(x)} ${n(y + h - r)} c`,
      `${n(x)} ${n(y + r)} l`,
      `${n(x)} ${n(y + r - k)} ${n(x + r - k)} ${n(y)} ${n(x + r)} ${n(y)} c`,
      'h',
    ];
    this.actual.push(p.join(' ') + ` ${o.fill && o.stroke ? 'B' : o.fill ? 'f' : 'S'}`);
  }

  /** Polígono relleno (para gráficos). */
  poligono(puntos: Array<[number, number]>, fill: Rgb) {
    if (puntos.length < 3) return;
    this.relleno(fill);
    const [p0, ...resto] = puntos;
    this.actual.push(`${n(p0[0])} ${n(p0[1])} m ${resto.map((p) => `${n(p[0])} ${n(p[1])} l`).join(' ')} h f`);
  }

  /**
   * Dona: segmentos [valor, color] en sentido horario desde arriba.
   * rExt / rInt: radios exterior e interior.
   */
  dona(cx: number, cy: number, rExt: number, rInt: number, segmentos: Array<[number, Rgb]>, vacio: Rgb) {
    const total = segmentos.reduce((s, [v]) => s + Math.max(0, v), 0);
    const arco = (a0: number, a1: number, color: Rgb) => {
      const pasos = Math.max(2, Math.ceil(((a1 - a0) / (2 * Math.PI)) * 96));
      const pts: Array<[number, number]> = [];
      for (let i = 0; i <= pasos; i++) {
        const a = a0 + ((a1 - a0) * i) / pasos;
        pts.push([cx + rExt * Math.sin(a), cy + rExt * Math.cos(a)]);
      }
      for (let i = pasos; i >= 0; i--) {
        const a = a0 + ((a1 - a0) * i) / pasos;
        pts.push([cx + rInt * Math.sin(a), cy + rInt * Math.cos(a)]);
      }
      this.poligono(pts, color);
    };
    if (!total) { arco(0, 2 * Math.PI - 1e-4, vacio); return; }
    let a = 0;
    for (const [v, color] of segmentos) {
      if (v <= 0) continue;
      const da = (2 * Math.PI * v) / total;
      arco(a, a + da - (da < 2 * Math.PI - 1e-3 ? 0.012 : 1e-4), color);
      a += da;
    }
  }

  circulo(cx: number, cy: number, r: number, fill: Rgb) {
    this.roundRect(cx - r, cy - r, 2 * r, 2 * r, r, { fill });
  }

  linea(x1: number, y1: number, x2: number, y2: number, color: Rgb, grosor = 0.8) {
    this.trazo(color, grosor);
    this.actual.push(`${n(x1)} ${n(y1)} m ${n(x2)} ${n(y2)} l S`);
  }

  texto(x: number, y: number, t: string, f: FuentePdf, size: number, color: Rgb, alinear: 'izq' | 'der' | 'centro' = 'izq') {
    const w = this.ancho_(t, f, size);
    const x0 = alinear === 'der' ? x - w : alinear === 'centro' ? x - w / 2 : x;
    const hexStr = aWinAnsi(t).map((b) => b.toString(16).padStart(2, '0')).join('');
    this.relleno(color);
    this.actual.push(`BT /F${this.idx(f)} ${n(size)} Tf ${n(x0)} ${n(y)} Td <${hexStr}> Tj ET`);
  }

  /** Dibuja una imagen en el rectángulo (x, y, w, h). La misma imagen se incrusta una sola vez. */
  imagen(img: ImagenPdf, x: number, y: number, w: number, h: number) {
    let i = this.imagenes.indexOf(img);
    if (i < 0) { this.imagenes.push(img); i = this.imagenes.length - 1; }
    this.actual.push(`q ${n(w)} 0 0 ${n(h)} ${n(x)} ${n(y)} cm /Im${i} Do Q`);
  }

  /** Arma el archivo PDF. */
  toBuffer(): Buffer {
    const objs: Buffer[] = [];
    const add = (b: Buffer | string) => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };
    const stream = (dict: string, data: Buffer) => {
      const z = deflateSync(data);
      return Buffer.concat([Buffer.from(`<< ${dict} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream', 'latin1')]);
    };

    // Reserva: 1 catálogo, 2 árbol de páginas.
    add('');
    add('');
    const fontRefs = this.fuentes.map((f) => {
      const ttf = Buffer.from(f.ttfBase64, 'base64');
      const file = add(stream(`/Length1 ${ttf.length}`, ttf));
      const desc = add(
        `<< /Type /FontDescriptor /FontName /${f.nombre} /Flags 32 /FontBBox [${f.bbox.join(' ')}] /ItalicAngle 0 ` +
        `/Ascent ${f.ascent} /Descent ${f.descent} /CapHeight ${f.capHeight} /StemV 80 /FontFile2 ${file} 0 R >>`,
      );
      return add(
        `<< /Type /Font /Subtype /TrueType /BaseFont /${f.nombre} /FirstChar 32 /LastChar 255 ` +
        `/Widths [${f.widths.join(' ')}] /Encoding /WinAnsiEncoding /FontDescriptor ${desc} 0 R >>`,
      );
    });
    const imgRefs = this.imagenes.map((img) => {
      const base = `/Type /XObject /Subtype /Image /Width ${img.ancho} /Height ${img.alto} /BitsPerComponent 8`;
      const smask = img.alfa ? add(stream(`${base} /ColorSpace /DeviceGray`, img.alfa)) : 0;
      return add(stream(`${base} /ColorSpace /DeviceRGB${smask ? ` /SMask ${smask} 0 R` : ''}`, img.rgb));
    });
    const xobjs = imgRefs.length ? ` /XObject << ${imgRefs.map((r, i) => `/Im${i} ${r} 0 R`).join(' ')} >>` : '';
    const recursos = `<< /Font << ${fontRefs.map((r, i) => `/F${i} ${r} 0 R`).join(' ')} >>${xobjs} >>`;
    const kids: number[] = [];
    for (const ops of this.paginas) {
      const contenido = add(stream('', Buffer.from(ops.join('\n'), 'latin1')));
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(this.ancho)} ${n(this.alto)}] /Resources ${recursos} /Contents ${contenido} 0 R >>`));
    }
    objs[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
    objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
    const tituloHex = 'FEFF' + Array.from(this.titulo).map((ch) => (ch.codePointAt(0) || 63).toString(16).padStart(4, '0').slice(-4)).join('');
    const info = add(`<< /Title <${tituloHex}> /Producer (GoPase) /Creator (GoPase) >>`);

    const partes: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    const offsets: number[] = [];
    let pos = partes[0].length;
    objs.forEach((o, i) => {
      offsets.push(pos);
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
      partes.push(b);
      pos += b.length;
    });
    const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    partes.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
    return Buffer.concat(partes);
  }
}
