// ─────────────────────────────────────────────────────────────────────────────
// Envío masivo de usuario y clave por WhatsApp — reglas puras.
//
// Alcance:
//   sin-sesion  solo quienes nunca han entrado (no se les cambia nada que usen).
//   todos       todos los residentes y vigilantes: a cada uno se le genera una
//               clave temporal NUEVA (la anterior deja de servir).
// Nunca incluye administradores ni superAdmin (no se bloquea a la
// administración), ni a quien lo envía.
// ─────────────────────────────────────────────────────────────────────────────

export type AlcanceEnvio = 'sin-sesion' | 'todos';

export const ROLES_ENVIO = ['propietario', 'inquilino', 'vigilante'];

const tel = (u: any) => String(u?.phone || u?.dato_8 || '').replace(/\D/g, '');

export interface DestinatarioEnvio { usuario: string; nombre: string; rol: string }

export function destinatariosEnvio(
  usuarios: any[],
  opts: { alcance: AlcanceEnvio; conSesion: Set<string>; actor?: string },
): { destinatarios: DestinatarioEnvio[]; sinTelefono: DestinatarioEnvio[] } {
  const actor = String(opts.actor || '').toLowerCase();
  const base = usuarios
    .map((u) => ({
      usuario: String(u?.usuario || u?.dato_1 || ''),
      nombre: String(u?.nombre || u?.dato_4 || u?.usuario || ''),
      rol: String(u?.rol || u?.dato_5 || '').toLowerCase(),
      tel: tel(u),
    }))
    .filter((u) => u.usuario && ROLES_ENVIO.includes(u.rol) && u.usuario.toLowerCase() !== actor)
    .filter((u) => opts.alcance === 'todos' || !opts.conSesion.has(u.usuario.toLowerCase()));
  const conTel = base.filter((u) => u.tel.length >= 7);
  const sinTel = base.filter((u) => u.tel.length < 7);
  const limpia = ({ usuario, nombre, rol }: any) => ({ usuario, nombre, rol });
  return { destinatarios: conTel.map(limpia), sinTelefono: sinTel.map(limpia) };
}

/** ¿Hay un envío en curso? (uno a la vez por conjunto; se libera tras 3 horas). */
export function envioEnCurso(estado: any, ahora = Date.now()): boolean {
  if (!estado || estado.estado !== 'enviando') return false;
  const inicio = Date.parse(String(estado.inicio || ''));
  return Number.isFinite(inicio) && ahora - inicio < 3 * 60 * 60 * 1000;
}
