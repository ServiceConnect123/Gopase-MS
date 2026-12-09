/**
 * Cifrado de las llaves de la pasarela de cada conjunto (AES-256-GCM).
 *
 * Las llaves privadas de la pasarela de un conjunto dan acceso a la plata del
 * conjunto: nunca se guardan en claro. La llave de cifrado sale de la variable
 * de entorno PASARELAS_SECRET_KEY (cualquier texto largo; se deriva a 32 bytes
 * con SHA-256). Sin esa variable no se pueden guardar llaves.
 *
 * Formato guardado: "v1:<iv base64>:<tag base64>:<datos base64>".
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const VERSION = 'v1';

function llaveDe(secreto: string): Buffer {
  return createHash('sha256').update(String(secreto), 'utf8').digest();
}

/** ¿Hay una llave de cifrado usable? (mínimo 16 caracteres). */
export function cifradoDisponible(secreto: string | undefined | null): boolean {
  return String(secreto ?? '').trim().length >= 16;
}

export function cifrar(texto: string, secreto: string): string {
  if (!cifradoDisponible(secreto)) throw new Error('Falta PASARELAS_SECRET_KEY en el servidor.');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', llaveDe(secreto), iv);
  const datos = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), datos.toString('base64')].join(':');
}

export function descifrar(guardado: string, secreto: string): string {
  if (!cifradoDisponible(secreto)) throw new Error('Falta PASARELAS_SECRET_KEY en el servidor.');
  const partes = String(guardado ?? '').split(':');
  if (partes.length !== 4 || partes[0] !== VERSION) throw new Error('Formato de llave cifrada desconocido.');
  const [, iv, tag, datos] = partes;
  const d = createDecipheriv('aes-256-gcm', llaveDe(secreto), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(datos, 'base64')), d.final()]).toString('utf8');
}
