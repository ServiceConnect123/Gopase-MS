/**
 * Cambio de la propia contraseña (OBS-44): quien cambia SU clave desde Mi
 * perfil debe escribir la actual. Así, una sesión abierta en un equipo ajeno no
 * basta para quedarse con la cuenta.
 *
 * No se pide cuando:
 *  - no hay nueva contraseña;
 *  - la cuenta tiene clave temporal (mustChangePassword): es el primer ingreso
 *    y la clave actual la generó la administración;
 *  - quien la cambia es otra persona con permiso (admin o superAdmin desde
 *    Propietarios): ese caso ya lo valida assertPuedeGestionar;
 *  - no hay usuario en el request (guard JWT apagado, modo legado).
 */
export interface CambioClave {
  /** Usuario del token (sub). Vacío/null si el guard JWT está apagado. */
  actorUid?: string | null;
  /** Usuario al que se le cambia la contraseña. */
  objetivo: string;
  /** La cuenta tiene clave temporal pendiente de cambio. */
  mustChangePassword: boolean;
  newPassword?: string;
}

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/[.#$/\[\]]/g, '_');

export function exigeClaveActual(c: CambioClave): boolean {
  if (!c.newPassword) return false;
  if (c.mustChangePassword) return false;
  const actor = norm(c.actorUid);
  if (!actor) return false;
  return actor === norm(c.objetivo);
}
