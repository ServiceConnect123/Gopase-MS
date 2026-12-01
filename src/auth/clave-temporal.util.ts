import { randomInt } from 'crypto';

/**
 * Clave temporal aleatoria (OBS-01).
 *
 * Antes, quien se creaba sin contraseña (personal, autoregistro por QR,
 * migración) recibía AUTH_TEMP_PASSWORD, la MISMA clave para todos y con un
 * valor por defecto escrito en el código. Ahora cada cuenta recibe una clave
 * distinta, con aleatoriedad criptográfica, y sigue marcada con
 * mustChangePassword para que la cambie al entrar.
 *
 * 12 caracteres con al menos una mayúscula, una minúscula, un número y un
 * símbolo (cumple PASSWORD_REGEX). Sin caracteres ambiguos (0/O, 1/l/I).
 */
export function claveTemporalAleatoria(largo = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*';
  const all = upper + lower + digits + symbols;
  const rand = (chars: string) => chars[randomInt(chars.length)];
  const parts = [rand(upper), rand(lower), rand(digits), rand(symbols)];
  while (parts.length < Math.max(largo, 8)) parts.push(rand(all));
  // Fisher-Yates: los tipos no quedan en posición fija.
  for (let i = parts.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [parts[i], parts[j]] = [parts[j], parts[i]];
  }
  return parts.join('');
}
