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

/**
 * Propietario: la fecha de ingreso es obligatoria al crearlo, porque desde ese
 * mes se le cobra la administración. Sin ella la tira de meses lo mostraba en
 * mora todo el año. Acepta AAAA-MM-DD (con o sin hora). Otros roles: no aplica.
 */
export function errorFechaIngreso(rol: unknown, fecha: unknown): string | null {
  if (String(rol ?? '').trim().toLowerCase() !== 'propietario') return null;
  const f = String(fecha ?? '').trim();
  if (!f) return 'La fecha de ingreso es obligatoria para un propietario.';
  if (!/^\d{4}-\d{2}-\d{2}/.test(f) || Number.isNaN(new Date(f.slice(0, 10)).getTime())) {
    return 'La fecha de ingreso no es válida (usa AAAA-MM-DD).';
  }
  return null;
}
