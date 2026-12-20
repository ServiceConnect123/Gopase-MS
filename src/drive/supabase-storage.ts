import { randomUUID } from 'crypto';

/**
 * Almacenamiento de imágenes y comprobantes en Supabase Storage (reemplaza la
 * subida a Google Drive vía Apps Script).
 *
 * Usa la API REST de Storage con la service role key, que vive SOLO en el
 * backend (variables de entorno). El frontend nunca la ve: sigue llamando a
 * /drive/upload y /drive/delete.
 *
 * El bucket es público y cada archivo lleva un UUID en el nombre: mismo modelo
 * que los enlaces de Drive "cualquiera con el enlace". Si el bucket no existe,
 * se crea en la primera subida.
 */
export interface SupabaseStorageConfig {
  /** https://<ref>.supabase.co */
  url: string;
  /** Service role key (solo backend). */
  key: string;
  bucket: string;
}

export type FetchLike = (input: string, init?: any) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const MAX_BYTES = 10 * 1024 * 1024;

/** Tipos que se aceptan (los mismos que se subían a Drive). */
export const MIME_PERMITIDOS = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];

/** Lee la configuración de Supabase de las variables de entorno; null si falta algo. */
export function configDesdeEnv(get: (k: string) => string | undefined): SupabaseStorageConfig | null {
  const url = String(get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const key = String(get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  const bucket = String(get('SUPABASE_STORAGE_BUCKET') || 'gopase-archivos').trim();
  if (!url || !key || !bucket) return null;
  return { url, key, bucket };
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

/** Nombre de archivo seguro conservando la extensión. */
export function nombreSeguro(fileName: string, mimeType: string): string {
  const ext = (String(fileName).match(/\.([a-z0-9]{2,5})$/i)?.[1] || extDeMime(mimeType)).toLowerCase();
  const base = segmento(String(fileName).replace(/\.[a-z0-9]{2,5}$/i, ''), 'archivo');
  return `${base}.${ext}`;
}

function extDeMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'jpg';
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

/** URL pública del objeto. */
export function urlPublica(cfg: SupabaseStorageConfig, ruta: string): string {
  return `${cfg.url}/storage/v1/object/public/${cfg.bucket}/${ruta.split('/').map(encodeURIComponent).join('/')}`;
}

/** Si la URL es de un objeto de este bucket, devuelve su ruta; si no, null. */
export function rutaDesdeUrl(cfg: SupabaseStorageConfig, url: string): string | null {
  const prefijo = `${cfg.url}/storage/v1/object/public/${cfg.bucket}/`;
  const s = String(url || '').trim();
  if (!s.startsWith(prefijo)) return null;
  const ruta = s.slice(prefijo.length).split('?')[0];
  return ruta ? ruta.split('/').map(decodeURIComponent).join('/') : null;
}

/** Host de Supabase (para la lista de hosts de imágenes permitidos). */
export function hostDe(cfg: SupabaseStorageConfig | null): string | null {
  if (!cfg) return null;
  try {
    return new URL(cfg.url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function headers(cfg: SupabaseStorageConfig, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${cfg.key}`, apikey: cfg.key, ...extra };
}

/** Crea el bucket público si no existe (idempotente: "ya existe" cuenta como éxito). */
export async function asegurarBucket(cfg: SupabaseStorageConfig, fetchFn: FetchLike): Promise<void> {
  const res = await fetchFn(`${cfg.url}/storage/v1/bucket`, {
    method: 'POST',
    headers: headers(cfg, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      id: cfg.bucket,
      name: cfg.bucket,
      public: true,
      file_size_limit: MAX_BYTES,
      allowed_mime_types: MIME_PERMITIDOS,
    }),
  });
  if (res.ok) return;
  const txt = await res.text();
  if (/already exists|duplicate/i.test(txt)) return;
  throw new Error(`No se pudo crear el bucket (HTTP ${res.status}): ${txt.substring(0, 120)}`);
}

function esBucketInexistente(status: number, txt: string): boolean {
  return (status === 400 || status === 404) && /bucket not found/i.test(txt);
}

/** Sube un archivo y devuelve su URL pública. Crea el bucket si hace falta. */
export async function subir(
  cfg: SupabaseStorageConfig,
  fetchFn: FetchLike,
  datos: Buffer,
  ruta: string,
  mimeType: string,
): Promise<string> {
  const enviar = () =>
    fetchFn(`${cfg.url}/storage/v1/object/${cfg.bucket}/${ruta.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'POST',
      headers: headers(cfg, { 'Content-Type': mimeType, 'x-upsert': 'false', 'Cache-Control': 'max-age=31536000' }),
      body: datos,
    });
  let res = await enviar();
  if (!res.ok) {
    const txt = await res.text();
    if (!esBucketInexistente(res.status, txt)) {
      throw new Error(`Supabase Storage respondió HTTP ${res.status}: ${txt.substring(0, 120)}`);
    }
    await asegurarBucket(cfg, fetchFn);
    res = await enviar();
    if (!res.ok) {
      const txt2 = await res.text();
      throw new Error(`Supabase Storage respondió HTTP ${res.status}: ${txt2.substring(0, 120)}`);
    }
  }
  return urlPublica(cfg, ruta);
}

/** Borra un objeto por su ruta. Idempotente: si no existe, igual es éxito. */
export async function borrar(cfg: SupabaseStorageConfig, fetchFn: FetchLike, ruta: string): Promise<void> {
  const res = await fetchFn(`${cfg.url}/storage/v1/object/${cfg.bucket}`, {
    method: 'DELETE',
    headers: headers(cfg, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes: [ruta] }),
  });
  if (res.ok || res.status === 404) return;
  const txt = await res.text();
  throw new Error(`Supabase Storage respondió HTTP ${res.status} al borrar: ${txt.substring(0, 120)}`);
}
