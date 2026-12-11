import sharp from 'sharp';
import * as QRCode from 'qrcode';
import type { ImagenPdf } from './pdf-mini';

/** Imagen en data URL (logo, firma, sello) → píxeles para el PDF. null si no se puede leer. */
export async function imagenDeDataUrl(dataUrl: string, max = 240): Promise<ImagenPdf | null> {
  const m = /^data:image\/[a-z+]+;base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return null;
  try {
    const { data, info } = await sharp(Buffer.from(m[1], 'base64'))
      .resize(max, max, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const px = info.width * info.height;
    const rgb = Buffer.alloc(px * 3);
    const alfa = Buffer.alloc(px);
    for (let i = 0; i < px; i++) {
      rgb[i * 3] = data[i * 4];
      rgb[i * 3 + 1] = data[i * 4 + 1];
      rgb[i * 3 + 2] = data[i * 4 + 2];
      alfa[i] = data[i * 4 + 3];
    }
    return { ancho: info.width, alto: info.height, rgb, alfa };
  } catch {
    return null;
  }
}

/** Módulos de un QR (true = negro). */
export function modulosQr(texto: string): boolean[][] {
  const qr = QRCode.create(texto, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => !!qr.modules.get(r, c)));
}
