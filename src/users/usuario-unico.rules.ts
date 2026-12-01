/**
 * Usuario único al registrar (OBS-26).
 *
 * El nombre de usuario se arma con el nombre completo ("QA Propietario
 * Temporal" -> "qapropietariotemporal"). Al eliminar a alguien se borra su
 * perfil, pero sus pagos, acuerdos, inquilinos y sesiones siguen apuntando a ese
 * usuario. Si luego se registra otra persona con el mismo nombre, heredaba todo
 * ese historial (pagos confirmados, "ya entró", etc.).
 *
 * Regla: si el usuario pedido tiene historial de una cuenta eliminada, se usa
 * el primer sufijo libre (qapropietariotemporal2, 3, ...). Funciones puras, sin
 * Firebase, para poder probarlas.
 */

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * Usuarios (en minúsculas) que tienen historial: pagos, acuerdos o inquilinos
 * que apuntan a ellos.
 */
export function usuariosConHistorial(
  pagos: Array<{ usuario?: unknown }> = [],
  acuerdos: Array<{ usuario?: unknown }> = [],
  usuarios: Array<{ inquilino?: { propietario?: unknown } | null }> = [],
): Set<string> {
  const out = new Set<string>();
  for (const p of pagos) if (norm(p?.usuario)) out.add(norm(p.usuario));
  for (const a of acuerdos) if (norm(a?.usuario)) out.add(norm(a.usuario));
  for (const u of usuarios) {
    const dueno = norm(u?.inquilino && typeof u.inquilino === 'object' ? u.inquilino.propietario : '');
    if (dueno) out.add(dueno);
  }
  return out;
}

/**
 * Devuelve `base` si está libre; si no, `base2`, `base3`, ... El usuario está
 * ocupado si existe un perfil con ese nombre o si quedó historial de una cuenta
 * eliminada.
 */
export function usuarioLibre(base: string, existentes: Set<string>, conHistorial: Set<string>, max = 999): string | null {
  const b = String(base || '').trim();
  if (!b) return null;
  const ocupado = (u: string) => existentes.has(norm(u)) || conHistorial.has(norm(u));
  if (!ocupado(b)) return b;
  for (let n = 2; n <= max; n++) {
    const cand = `${b}${n}`;
    if (!ocupado(cand)) return cand;
  }
  return null;
}
