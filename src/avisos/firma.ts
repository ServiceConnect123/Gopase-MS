import sharp from 'sharp';

/**
 * Firma dibujada en la app (dedo o mouse). El cliente manda los trazos, no una
 * imagen: así web y móvil firman igual y el servidor dibuja siempre el mismo PNG.
 *
 *   { ancho, alto, trazos: [[[x, y], [x, y], ...], ...] }  (coordenadas del lienzo)
 */

export interface TrazosFirma {
  ancho: number;
  alto: number;
  trazos: number[][][];
}

const MAX_TRAZOS = 200;
const MAX_PUNTOS = 6000;

/** Valida y limpia los trazos. Devuelve un texto de error o los trazos listos. */
export function validarTrazos(raw: any): { ok: true; firma: TrazosFirma } | { ok: false; error: string } {
  const ancho = Number(raw?.ancho), alto = Number(raw?.alto);
  if (!(ancho >= 100 && ancho <= 2000 && alto >= 50 && alto <= 1000)) return { ok: false, error: 'El área de firma no es válida.' };
  if (!Array.isArray(raw?.trazos) || !raw.trazos.length) return { ok: false, error: 'Dibuja tu firma antes de guardarla.' };
  if (raw.trazos.length > MAX_TRAZOS) return { ok: false, error: 'La firma tiene demasiados trazos.' };
  let puntos = 0;
  let largo = 0;
  const trazos: number[][][] = [];
  for (const t of raw.trazos) {
    if (!Array.isArray(t)) continue;
    const limpio: number[][] = [];
    for (const p of t) {
      const x = Number(p?.[0]), y = Number(p?.[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const q = [Math.round(Math.min(Math.max(x, 0), ancho) * 10) / 10, Math.round(Math.min(Math.max(y, 0), alto) * 10) / 10];
      const prev = limpio[limpio.length - 1];
      if (prev) largo += Math.hypot(q[0] - prev[0], q[1] - prev[1]);
      limpio.push(q);
    }
    puntos += limpio.length;
    if (puntos > MAX_PUNTOS) return { ok: false, error: 'La firma tiene demasiados puntos.' };
    if (limpio.length) trazos.push(limpio);
  }
  // Un punto o un rayón corto no es una firma.
  if (largo < Math.min(ancho, alto) * 0.6) return { ok: false, error: 'La firma es muy corta. Fírmala de nuevo.' };
  return { ok: true, firma: { ancho, alto, trazos } };
}

/** SVG de la firma (tinta azul oscura, trazo redondeado). */
export function svgFirma(f: TrazosFirma, tinta = '#1E2A5A'): string {
  const grosor = Math.max(2.5, Math.min(f.ancho, f.alto) / 60);
  const paths = f.trazos
    .map((t) => {
      if (t.length === 1) return `<circle cx="${t[0][0]}" cy="${t[0][1]}" r="${grosor / 2}" fill="${tinta}"/>`;
      const d = t.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(' ');
      return `<path d="${d}" fill="none" stroke="${tinta}" stroke-width="${grosor}" stroke-linecap="round" stroke-linejoin="round"/>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${f.ancho}" height="${f.alto}" viewBox="0 0 ${f.ancho} ${f.alto}">${paths}</svg>`;
}

/** PNG transparente recortado al trazo (máx. 600×200), como data URL. */
export async function pngFirma(f: TrazosFirma): Promise<string> {
  const png = await sharp(Buffer.from(svgFirma(f)), { density: 144 })
    .trim()
    .resize(600, 200, { fit: 'inside', withoutEnlargement: false })
    .png({ compressionLevel: 9 })
    .toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}
