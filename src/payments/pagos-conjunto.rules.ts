/**
 * Filtro de pagos de un conjunto: los de sus usuarios actuales y, además, los
 * de usuarios que ya no existen (eliminados) si el pago quedó marcado con ese
 * conjunto. Antes solo contaban los de usuarios actuales, así que al eliminar
 * un propietario su dinero ya confirmado salía de Pagos y de Finanzas (OBS-24).
 */
export function pagosDelConjunto(
  usuarios: Array<{ usuario?: string; conjunto?: string }>,
  conjunto: string,
): (p: { usuario?: string; conjunto?: string }) => boolean {
  const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
  const existentes = new Set(usuarios.map((u) => n(u.usuario)));
  const delConjunto = new Set(usuarios.filter((u) => (u.conjunto || '') === conjunto).map((u) => n(u.usuario)));
  return (p) => {
    const u = n(p.usuario);
    if (delConjunto.has(u)) return true;
    return !existentes.has(u) && n(p.conjunto) !== '' && n(p.conjunto) === n(conjunto);
  };
}
