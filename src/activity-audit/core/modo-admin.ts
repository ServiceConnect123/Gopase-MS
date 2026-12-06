// ==========================================
// activity-audit · modo administrador del superadmin
// ==========================================

/**
 * Id del ingreso del superadmin en modo administrador (encabezado `X-Modo-Admin`,
 * que el frontend envía mientras trabaja dentro de un conjunto), o null.
 * Solo cuenta si la petición está autenticada como superadmin: para cualquier
 * otro rol el encabezado se ignora y nada cambia.
 */
export function modoAdminDe(req: any): string | null {
  const rol = String(req?.user?.rol || req?.user?.role || '').toLowerCase().replace(/[\s_-]/g, '');
  if (rol !== 'superadmin') return null;
  const h = req?.headers?.['x-modo-admin'];
  const id = String(Array.isArray(h) ? h[0] : h ?? '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}
