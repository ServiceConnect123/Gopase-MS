import { createHash, randomInt, timingSafeEqual } from 'crypto';

/**
 * Recuperar el acceso con un código por WhatsApp (reglas puras).
 *   - 6 dígitos, vence a los 10 minutos.
 *   - Máximo 3 envíos por hora por cuenta y 5 intentos por código.
 *   - Se guarda solo el hash del código.
 */
export const VIGENCIA_MS = 10 * 60 * 1000;
export const MAX_ENVIOS_HORA = 3;
export const MAX_INTENTOS = 5;

export type Recuperacion = { hash: string; expira: number; intentos: number; envios: number[] };

export const generarCodigo = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

export const hashCodigo = (codigo: string, usuario: string, secreto: string): string =>
  createHash('sha256').update(`${secreto}|${usuario}|${String(codigo).replace(/\D/g, '')}`).digest('hex');

/** Envíos de la última hora (para el tope). */
export const enviosRecientes = (envios: number[] | undefined, ahora: number): number[] =>
  (Array.isArray(envios) ? envios : []).filter((t) => ahora - Number(t) < 60 * 60 * 1000);

export function puedeEnviar(prev: Recuperacion | null, ahora: number): { ok: boolean; envios: number[] } {
  const envios = enviosRecientes(prev?.envios, ahora);
  return { ok: envios.length < MAX_ENVIOS_HORA, envios };
}

export type Verificacion = 'ok' | 'sin_codigo' | 'vencido' | 'bloqueado' | 'incorrecto';

export function verificar(prev: Recuperacion | null, codigo: string, usuario: string, secreto: string, ahora: number): Verificacion {
  if (!prev?.hash) return 'sin_codigo';
  if (ahora > Number(prev.expira)) return 'vencido';
  if (Number(prev.intentos || 0) >= MAX_INTENTOS) return 'bloqueado';
  const a = Buffer.from(hashCodigo(codigo, usuario, secreto));
  const b = Buffer.from(String(prev.hash));
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'incorrecto';
}

export const MENSAJE_VERIFICACION: Record<Exclude<Verificacion, 'ok'>, string> = {
  sin_codigo: 'Primero pide un código.',
  vencido: 'El código venció. Pide uno nuevo.',
  bloqueado: 'Demasiados intentos con este código. Pide uno nuevo.',
  incorrecto: 'El código no coincide. Revísalo e inténtalo de nuevo.',
};

/** Respuesta igual exista o no la cuenta: no revela quién está registrado. */
export const RESPUESTA_SOLICITUD =
  'Si los datos coinciden con una cuenta, te enviamos un código al WhatsApp que tienes registrado en el conjunto. Vence en 10 minutos.';

export const textoCodigo = (nombre: string, codigo: string): string =>
  `Hola ${String(nombre || '').split(/\s+/)[0] || ''} 👋\n\n` +
  `Tu código para recuperar el acceso a *GoPase* es: *${codigo}*\n\n` +
  `Vence en 10 minutos. Si no lo pediste, ignora este mensaje; tu contraseña no cambia.`;
