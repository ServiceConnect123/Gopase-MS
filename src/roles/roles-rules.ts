/**
 * Reglas de roles y permisos (diseño "GoPase · Roles y permisos").
 *
 *  - Roles del sistema: admin, vigilante, propietario, inquilino y superAdmin.
 *    Solo el superAdmin los edita; no se eliminan.
 *  - Roles personalizados: siempre de un conjunto. Los crea el superAdmin (eligiendo
 *    el conjunto) o el admin (solo para su conjunto).
 *  - Permisos: solo las vistas asignables. Las vistas exclusivas del superAdmin
 *    (Roles, Conjuntos, Monitoreo, Facturación) y las que todos ven (Inicio,
 *    Perfil, Configuración) no se guardan en un rol.
 */
export const ROLES_SISTEMA = ['superadmin', 'admin', 'vigilante', 'propietario', 'inquilino', 'contador'];

export const VISTAS_ASIGNABLES = [
  '/app/payments', '/app/expenses', '/app/bulk-finance', '/app/kpi', '/app/reports',
  '/app/noticias', '/app/avisos', '/app/owners', '/app/inquilinos', '/app/zones', '/app/reservations',
  '/app/guests', '/app/events', '/app/pqrs', '/app/agreements',
  '/app/surveillance',
];

/**
 * Vistas asignables que incluye el plan de un conjunto. Mis inquilinos no depende
 * del plan; Avisos va con Noticias (mismo alias que en el frontend).
 */
export function vistasDelPlan(modulosPlan: unknown): string[] {
  const mods = Array.isArray(modulosPlan) ? modulosPlan.map((m) => String(m)) : [];
  return VISTAS_ASIGNABLES.filter(
    (v) => v === '/app/inquilinos' || mods.includes(v) || (v === '/app/avisos' && mods.includes('/app/noticias')),
  );
}

/** Apaga los permisos que el plan no incluye. */
export function recortarAlPlan<T extends { path: string; status: boolean }>(permisos: T[], permitidas: string[]): T[] {
  return permisos.map((p) => (p.status && !permitidas.includes(p.path) ? { ...p, status: false } : p));
}

/** Versión del formato de permisos: con v2 los permisos del rol mandan en el menú. */
export const VERSION_PERMISOS = 2;

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

export const esRolSistema = (idOrName: unknown) => ROLES_SISTEMA.includes(norm(idOrName));

/** El rol (registro) es del sistema por su id o por su nombre. */
export const rolEsDelSistema = (r: { id?: unknown; name?: unknown; nombre?: unknown }) =>
  esRolSistema(r?.id) || esRolSistema(r?.name ?? r?.nombre);

/**
 * Normaliza la lista de permisos a [{ path, name, status }] solo con vistas
 * asignables (sin duplicados). Acepta strings o objetos.
 */
export function limpiarPermisos(raw: any): Array<{ path: string; name: string; status: boolean }> {
  const lista = Array.isArray(raw) ? raw : [];
  const vistos = new Set<string>();
  const out: Array<{ path: string; name: string; status: boolean }> = [];
  for (const p of lista) {
    const path = String(typeof p === 'string' ? p : p?.path ?? '').trim();
    if (!VISTAS_ASIGNABLES.includes(path) || vistos.has(path)) continue;
    vistos.add(path);
    const status = typeof p === 'string' ? true : p?.status === true;
    out.push({ path, name: String(typeof p === 'string' ? '' : p?.name ?? '').slice(0, 60), status });
  }
  return out;
}

/**
 * Rol del sistema «contador»: solo consulta (Pagos, Gastos, Finanzas y Acuerdos) (el ReadOnlyGuard bloquea sus
 * escrituras). Estas son sus vistas; el registro se crea solo si falta.
 */
export const VISTAS_CONTADOR = ['/app/payments', '/app/expenses', '/app/kpi', '/app/agreements'];
export const ROL_CONTADOR = {
  id: 'contador',
  name: 'contador',
  conjunto: '',
  permissions: VISTAS_CONTADOR.map((path) => ({ path, status: true })),
};
