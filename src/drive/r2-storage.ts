import { randomUUID } from 'crypto';
import { AwsClient } from 'aws4fetch';

/**
 * Almacenamiento de imágenes y comprobantes en Cloudflare R2 (reemplaza la
 * subida a Google Drive vía Apps Script).
 *
 * Usa la API compatible con S3 de R2, firmada con las claves de acceso (solo
 * en variables de entorno del backend). El frontend nunca las ve: sigue
 * llamando a /drive/upload y /drive/delete.
 *
 * Los archivos se leen por la URL pública del bucket (R2_PUBLIC_URL: dominio
 * propio o r2.dev) y cada nombre lleva un UUID: mismo modelo que los enlaces de
 * Drive "cualquiera con el enlace".
 */
export interface R2Config {
  /** https://<account_id>.r2.cloudflarestorage.com */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Base pública de lectura, sin barra final (https://archivos.dominio.com o https://pub-xxx.r2.dev). */
  publicUrl: string;
}

export type FetchLike = (input: string, init?: any) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const MAX_BYTES = 10 * 1024 * 1024;

/** Tipos que se aceptan (los mismos que se subían a Drive). */
export const MIME_PERMITIDOS = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];

/** Lee la configuración de R2 de las variables de entorno; null si falta algo. */
export function configDesdeEnv(get: (k: string) => string | undefined): R2Config | null {
  const v = (k: string) => String(get(k) || '').trim();
  const accountId = v('R2_ACCOUNT_ID');
  const accessKeyId = v('R2_ACCESS_KEY_ID');
  const secretAccessKey = v('R2_SECRET_ACCESS_KEY');
  const bucket = v('R2_BUCKET');
  const publicUrl = v('R2_PUBLIC_URL').replace(/\/+$/, '');
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !/^https:\/\//.test(publicUrl)) return null;
  return { endpoint: `https://${accountId}.r2.cloudflarestorage.com`, accessKeyId, secretAccessKey, bucket, publicUrl };
}

/** Segmento de ruta seguro: minúsculas, sin tildes, solo [a-z0-9_-]. */
export function segmento(raw: unknown, porDefecto = 'general'): string {
  const s = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  // Un segmento de una sola letra "d" haría que el frontend lo confunda con un
  // enlace de Drive (/d/<id>): se evita con un mínimo de 2 caracteres.
  return s.length >= 2 ? s : porDefecto;
}

function extDeMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'jpg';
}

/** Nombre de archivo seguro conservando la extensión. */
export function nombreSeguro(fileName: string, mimeType: string): string {
  const ext = (String(fileName).match(/\.([a-z0-9]{2,5})$/i)?.[1] || extDeMime(mimeType)).toLowerCase();
  const base = segmento(String(fileName).replace(/\.[a-z0-9]{2,5}$/i, ''), 'archivo');
  return `${base}.${ext}`;
}

/**
 * Ruta del objeto: <carpeta>/<año>/<mes>/<uuid>_<nombre>.
 * La carpeta sale del nombre (o del id de carpeta de Drive del conjunto, que es
 * estable por conjunto), así los archivos de cada conjunto quedan agrupados.
 */
export function rutaObjeto(fileName: string, mimeType: string, carpeta?: string, ahora = new Date(), id = randomUUID()): string {
  const anio = String(ahora.getFullYear());
  const mes = String(ahora.getMonth() + 1).padStart(2, '0');
  return `${segmento(carpeta)}/${anio}/${mes}/${id}_${nombreSeguro(fileName, mimeType)}`;
}

const codificar = (ruta: string) => ruta.split('/').map(encodeURIComponent).join('/');

/** URL pública del objeto. */
export function urlPublica(cfg: R2Config, ruta: string): string {
  return `${cfg.publicUrl}/${codificar(ruta)}`;
}

/** Si la URL es de un objeto de este bucket (por su URL pública), devuelve su ruta; si no, null. */
export function rutaDesdeUrl(cfg: R2Config, url: string): string | null {
  const prefijo = `${cfg.publicUrl}/`;
  const s = String(url || '').trim();
  if (!s.startsWith(prefijo)) return null;
  const ruta = s.slice(prefijo.length).split('?')[0];
  return ruta ? ruta.split('/').map(decodeURIComponent).join('/') : null;
}

/** Host público de R2 (para la lista de hosts de imágenes permitidos). */
export function hostDe(cfg: R2Config | null): string | null {
  if (!cfg) return null;
  try {
    return new URL(cfg.publicUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** fetch firmado con SigV4 para la API S3 de R2. */
export function fetchFirmado(cfg: R2Config): FetchLike {
  const cliente = new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: 's3',
    region: 'auto',
  });
  return (input, init) => cliente.fetch(input, init) as any;
}

/** Sube un archivo y devuelve su URL pública. */
export async function subir(cfg: R2Config, fetchFn: FetchLike, datos: Buffer, ruta: string, mimeType: string): Promise<string> {
  const res = await fetchFn(`${cfg.endpoint}/${cfg.bucket}/${codificar(ruta)}`, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType, 'Cache-Control': 'public, max-age=31536000, immutable' },
    body: datos,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`R2 respondió HTTP ${res.status}: ${txt.substring(0, 160)}`);
  }
  return urlPublica(cfg, ruta);
}

/** Borra un objeto por su ruta. Idempotente: S3/R2 responde 204 aunque no exista. */
export async function borrar(cfg: R2Config, fetchFn: FetchLike, ruta: string): Promise<void> {
  const res = await fetchFn(`${cfg.endpoint}/${cfg.bucket}/${codificar(ruta)}`, { method: 'DELETE' });
  if (res.ok || res.status === 404) return;
  const txt = await res.text();
  throw new Error(`R2 respondió HTTP ${res.status} al borrar: ${txt.substring(0, 160)}`);
}
