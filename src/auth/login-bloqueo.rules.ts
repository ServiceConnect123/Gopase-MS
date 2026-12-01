import { esInquilino, mensajeAccesoInquilino } from '../tenants/tenant-rules';

/**
 * Mensaje para una cuenta DESHABILITADA en Firebase Auth (código USER_DISABLED).
 *
 * Al retirarle el acceso a un inquilino, su cuenta se deshabilita en Auth; el
 * login respondía el genérico "Credenciales incorrectas" (OBS-31). Ahora:
 *  - inquilino: el motivo de su arriendo (retirado, vencido, por empezar);
 *  - cualquier otro: que la cuenta está desactivada y a quién acudir.
 * Función pura (sin Firebase) para poder probarla.
 */
export function mensajeCuentaDeshabilitada(perfil: { rol?: unknown; inquilino?: any } | null | undefined): string {
  if (perfil && esInquilino(perfil.rol)) {
    return (
      mensajeAccesoInquilino(perfil.inquilino) ||
      'Tu acceso como inquilino fue retirado. Si es un error, habla con el propietario de la unidad.'
    );
  }
  return 'Tu cuenta está desactivada. Habla con la administración del conjunto.';
}
