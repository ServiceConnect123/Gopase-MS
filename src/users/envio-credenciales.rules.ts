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

/** Link informativo opcional del envío masivo: http(s), sin espacios, máx. 300 caracteres. */
export function linkInformativo(raw: unknown): { ok: true; link: string } | { ok: false; message: string } {
  const v = String(raw ?? '').trim();
  if (!v) return { ok: true, link: '' };
  const conEsquema = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  if (conEsquema.length > 300 || /\s/.test(conEsquema)) return { ok: false, message: 'El link informativo no es válido.' };
  try {
    const u = new URL(conEsquema);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.')) return { ok: false, message: 'El link informativo no es válido.' };
    return { ok: true, link: u.toString() };
  } catch {
    return { ok: false, message: 'El link informativo no es válido.' };
  }
}

export const MAX_LINKS = 5;

/**
 * Varios links informativos con un título opcional cada uno. Ignora las filas
 * vacías; si alguno no es válido, lo dice con su número.
 */
export function linksInformativos(raw: unknown): { ok: true; links: Array<{ titulo: string; url: string }> } | { ok: false; message: string } {
  const lista = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: Array<{ titulo: string; url: string }> = [];
  for (const [i, item] of lista.entries()) {
    const url = typeof item === 'string' ? item : (item as any)?.url;
    const titulo = typeof item === 'string' ? '' : String((item as any)?.titulo ?? '').trim().slice(0, 60);
    if (!String(url ?? '').trim()) continue;
    const l = linkInformativo(url);
    if (!l.ok) return { ok: false, message: `El link ${i + 1} no es válido.` };
    out.push({ titulo, url: l.link });
  }
  if (out.length > MAX_LINKS) return { ok: false, message: `Puedes agregar hasta ${MAX_LINKS} links.` };
  return { ok: true, links: out };
}

/** Bloque del mensaje con los links («ℹ️ Más información:» y uno por línea). */
export function textoLinks(links: Array<{ titulo: string; url: string }>): string {
  if (!links.length) return '';
  if (links.length === 1) return `ℹ️ *Más información${links[0].titulo ? ` (${links[0].titulo})` : ''}:* ${links[0].url}\n\n`;
  return `ℹ️ *Más información:*\n${links.map((l) => `• ${l.titulo ? `${l.titulo}: ` : ''}${l.url}`).join('\n')}\n\n`;
}
