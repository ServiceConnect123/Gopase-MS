// ─────────────────────────────────────────────────────────────────────────────
// Entrega de accesos cuando el residente escribe primero — reglas puras.
//
// El residente escribe al WhatsApp GLOBAL de GoPase («quiero mis accesos») y el
// agente le responde con su usuario y un ENLACE DE ACTIVACIÓN de un solo uso
// (48 h) donde crea su propia clave. Responder en un chat que abrió el
// residente es lo que WhatsApp permite; escribirle primero a muchos no.
// ─────────────────────────────────────────────────────────────────────────────

export const ult10 = (t: unknown) => String(t ?? '').replace(/\D/g, '').slice(-10);
const sinTildes = (s: unknown) => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Vigencia del enlace de activación. */
export const VIGENCIA_ACTIVACION_MS = 48 * 60 * 60 * 1000;
/** Pedidos de accesos por teléfono al día. */
export const MAX_PEDIDOS_DIA = 3;
/** Texto que trae el enlace wa.me del kit. */
export const TEXTO_PEDIDO = 'Hola GoPase, quiero mis accesos';

/** ¿El mensaje pide los datos de acceso? */
export function pideAccesos(texto: unknown): boolean {
  const t = sinTildes(texto);
  if (!t) return false;
  if (t.includes(sinTildes(TEXTO_PEDIDO))) return true;
  return /\b(mis accesos|mi acceso|accesos|acceso a la app|mis datos de acceso|mi usuario|mi clave|mi contrasena|olvide (mi )?(clave|contrasena|usuario)|no puedo entrar|como entro|activar (mi )?cuenta|recuperar (mi )?(clave|contrasena|cuenta))\b/.test(t);
}

const ROLES = ['propietario', 'inquilino', 'vigilante', 'admin'];

export interface CuentaAcceso { usuario: string; nombre: string; conjunto: string; unidad: string; rol: string }

/** Cuentas activas registradas con ese teléfono (puede haber varias unidades). Nunca superAdmin. */
export function cuentasPorTelefono(usuarios: any[], telefono: string): CuentaAcceso[] {
  const tel = ult10(telefono);
  if (tel.length < 10) return [];
  return (usuarios || [])
    .filter((u) => u && ult10(u.phone ?? u.telefono) === tel && u.eliminado !== true && u.activo !== false)
    .map((u) => ({
      usuario: String(u.usuario || ''),
      nombre: String(u.nombre || u.usuario || ''),
      conjunto: String(u.conjunto || ''),
      unidad: String(u.parcela || ''),
      rol: String(u.rol || '').toLowerCase(),
    }))
    .filter((c) => c.usuario && ROLES.includes(c.rol));
}

export interface LinkInfo { titulo: string; url: string }

function textoLinks(links: LinkInfo[]): string {
  if (!links?.length) return '';
  if (links.length === 1) return `\n\nℹ️ *Más información${links[0].titulo ? ` (${links[0].titulo})` : ''}:* ${links[0].url}`;
  return `\n\nℹ️ *Más información:*\n${links.map((l) => `• ${l.titulo ? `${l.titulo}: ` : ''}${l.url}`).join('\n')}`;
}

/** Respuesta con los accesos: una sección por cuenta (unidad), con su enlace. */
export function mensajeAccesos(
  nombre: string,
  cuentas: Array<{ cuenta: CuentaAcceso; acceso: { etiqueta: string; valor: string }; enlace: string; links: LinkInfo[] }>,
): string {
  const primer = String(nombre || '').trim().split(/\s+/)[0] || '';
  const encabezado = `¡Hola${primer ? ` ${primer}` : ''}! 👋 Estos son tus datos para entrar a *GoPase*:`;
  const bloques = cuentas.map(({ cuenta, acceso, enlace, links }) => {
    const donde = [cuenta.conjunto, cuenta.unidad].filter(Boolean).join(' · ');
    return (
      `${cuentas.length > 1 ? `\n\n🏠 *${donde || cuenta.usuario}*` : `\n\n🏠 ${donde}`}` +
      `\n👤 *${acceso.etiqueta}:* ${acceso.valor}` +
      `\n🔑 *Crea tu clave aquí:* ${enlace}` +
      textoLinks(links)
    );
  });
  return (
    encabezado +
    bloques.join('') +
    '\n\n_El enlace sirve una sola vez y vence en 48 horas. Si vence, vuelve a escribir «quiero mis accesos»._'
  );
}

export const RESPUESTA_NO_REGISTRADO =
  'Hola 👋 No encontramos una cuenta de GoPase con este número de WhatsApp. ' +
  'Pídele a la administración de tu conjunto que registre tu número y vuelve a escribir «quiero mis accesos».';

export const RESPUESTA_SIN_NUMERO =
  'Hola 👋 No pudimos leer tu número de WhatsApp. Escríbenos desde el número que tienes registrado en tu conjunto, ' +
  'o pídele tus accesos a la administración.';

export const RESPUESTA_LIMITE_ACCESOS =
  'Ya te enviamos tus accesos varias veces hoy. Usa el último enlace que te llegó, o vuelve a intentarlo mañana.';

/** Clave nueva: 8+ caracteres, con letras y números. Devuelve el problema o ''. */
export function problemaClave(clave: unknown): string {
  const c = String(clave ?? '');
  if (c.length < 8) return 'La clave debe tener al menos 8 caracteres.';
  if (c.length > 64) return 'La clave es demasiado larga.';
  if (!/[a-zA-Z]/.test(c) || !/\d/.test(c)) return 'La clave debe tener letras y números.';
  return '';
}

/** ¿El token sigue sirviendo? */
export function estadoToken(t: any, ahora = Date.now()): 'ok' | 'usado' | 'vencido' | 'invalido' {
  if (!t || !t.usuario) return 'invalido';
  if (t.usado) return 'usado';
  if (Number(t.vence) < ahora) return 'vencido';
  return 'ok';
}

/** Enlace wa.me al número global con el pedido ya escrito. */
export function enlacePedido(numeroGlobal: string): string {
  const n = String(numeroGlobal || '').replace(/\D/g, '');
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(TEXTO_PEDIDO)}` : '';
}

/** Mensaje para pegar en el grupo del conjunto (lo envía la administración desde su teléfono). */
export function mensajeGrupo(conjunto: string, enlace: string): string {
  return (
    `📲 *${conjunto || 'Nuestro conjunto'} ya está en GoPase*\n\n` +
    'Ahí puedes pagar la administración, ver tus pagos, registrar invitados y recibir avisos.\n\n' +
    `Para recibir tu usuario y crear tu clave, toca este enlace y envía el mensaje:\n👉 ${enlace}\n\n` +
    '_Escríbele desde el número que tienes registrado en el conjunto._'
  );
}
