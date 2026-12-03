/**
 * El número de WhatsApp es obligatorio en todo usuario: por ahí recibe sus
 * accesos, recibos y avisos, y con él se le reconoce cuando escribe al
 * WhatsApp de GoPase pidiendo sus accesos. Reglas puras para poder probarlas.
 */

/** Solo dígitos. */
export const digitosTelefono = (t: unknown) => String(t ?? '').replace(/\D/g, '');

/** Devuelve el error si el número no sirve como WhatsApp, o null si está bien. */
export function errorWhatsapp(t: unknown): string | null {
  const d = digitosTelefono(t);
  if (!d) return 'El número de WhatsApp es obligatorio.';
  if (d.length < 10) return 'El número de WhatsApp debe tener al menos 10 dígitos.';
  if (d.length > 15) return 'El número de WhatsApp tiene demasiados dígitos.';
  return null;
}
