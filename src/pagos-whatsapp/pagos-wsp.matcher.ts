import { esInquilino, estadoInquilino, tieneCartera } from '../tenants/tenant-rules';
import { PagoWspParseado, mismaUnidad, normTelefono } from './pagos-wsp.parser';

/**
 * Identifica a quién corresponde un pago enviado por WhatsApp, dentro del
 * conjunto del número vinculado: por usuario, documento o teléfono escritos en
 * el mensaje o, si no escribió ninguno, por el teléfono que lo envía.
 */

export interface UsuarioWsp {
  usuario: string;
  nombre?: string;
  rol?: string;
  phone?: string;
  telefono?: string;
  docNum?: string;
  documentNumber?: string;
  conjunto?: string;
  parcela?: string;
  inquilino?: any;
}

export type ResultadoMatch =
  | {
      ok: true;
      /** Persona identificada (propietario o inquilino). */
      persona: UsuarioWsp;
      /** Cuenta de cartera donde va el pago (el propietario si es inquilino). */
      cuenta: UsuarioWsp;
      via: 'usuario' | 'documento' | 'telefono' | 'remitente' | 'unidad';
      /**
       * Solo con via 'unidad': el nombre escrito o el teléfono que envía
       * coinciden con alguien de esa unidad (si no, el admin debe revisarlo).
       */
      confirmado?: boolean;
      /** El que envía no es el titular identificado. */
      enviadoPorOtro: boolean;
      pagadoPor: { usuario: string; nombre: string; rol: string } | null;
    }
  | { ok: false; motivo: 'sin_identificador' | 'no_encontrado' | 'ambiguo' | 'sin_cartera' | 'inquilino_sin_permiso' | 'unidad_no_encontrada' };

const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
const doc = (u: UsuarioWsp) => String(u.docNum ?? u.documentNumber ?? '').replace(/\D/g, '');
const tel = (u: UsuarioWsp) => normTelefono(u.phone ?? u.telefono);

function cuentaDe(persona: UsuarioWsp, todos: UsuarioWsp[]):
  | { ok: true; cuenta: UsuarioWsp; pagadoPor: { usuario: string; nombre: string; rol: string } | null }
  | { ok: false; motivo: 'sin_cartera' | 'inquilino_sin_permiso' } {
  if (esInquilino(persona.rol)) {
    const d = persona.inquilino || {};
    const dueno = todos.find((u) => n(u.usuario) === n(d.propietario));
    if (!dueno || d.pagaAdministracion !== true || estadoInquilino(d) !== 'activo') return { ok: false, motivo: 'inquilino_sin_permiso' };
    return { ok: true, cuenta: dueno, pagadoPor: { usuario: persona.usuario, nombre: String(persona.nombre || persona.usuario), rol: 'inquilino' } };
  }
  if (!tieneCartera(persona.rol)) return { ok: false, motivo: 'sin_cartera' };
  return { ok: true, cuenta: persona, pagadoPor: null };
}

const sinTildes = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * ¿El texto menciona a la persona? Al menos una palabra de su nombre (3+ letras)
 * aparece en el texto, sin importar tildes ni mayúsculas.
 */
export function nombreEnTexto(nombre: unknown, texto: unknown): boolean {
  const palabras = new Set(sinTildes(texto).split(/[^a-zñ]+/).filter(Boolean));
  return sinTildes(nombre)
    .split(/[^a-zñ]+/)
    .filter((w) => w.length >= 3)
    .some((w) => palabras.has(w));
}

/**
 * Pagador por la UNIDAD escrita ("parcela 16B"). La cuenta es la que paga cuota
 * en esa unidad; si hay varias, desempatan el teléfono que envía o el nombre
 * escrito. Si quien envía es el inquilino de esa unidad (habilitado), queda
 * como quien pagó.
 */
function porUnidad(params: { usuarios: UsuarioWsp[]; delConjunto: UsuarioWsp[]; unidad: string[]; remitente: string; texto?: string }): ResultadoMatch {
  const { usuarios, delConjunto, unidad, remitente, texto } = params;
  const enUnidad = delConjunto.filter((u) => n(u.rol) !== 'desactivado' && mismaUnidad(unidad, u.parcela));
  const cuentas = enUnidad.filter((u) => tieneCartera(u.rol));
  if (!cuentas.length) return { ok: false, motivo: 'unidad_no_encontrada' };
  const porTel = (l: UsuarioWsp[]) => (remitente ? l.filter((u) => tel(u) === remitente) : []);
  const porNombre = (l: UsuarioWsp[]) => l.filter((u) => nombreEnTexto(u.nombre, texto));
  let cuenta = cuentas.length === 1 ? cuentas[0] : undefined;
  if (!cuenta) {
    const t = porTel(cuentas);
    const nn = porNombre(cuentas);
    cuenta = t.length === 1 ? t[0] : nn.length === 1 ? nn[0] : undefined;
    if (!cuenta) return { ok: false, motivo: 'ambiguo' };
  }
  let persona: UsuarioWsp = cuenta;
  let pagadoPor: { usuario: string; nombre: string; rol: string } | null = null;
  const remitentePersona = porTel(enUnidad)[0];
  if (remitentePersona && esInquilino(remitentePersona.rol)) {
    const c = cuentaDe(remitentePersona, usuarios);
    if (c.ok && n(c.cuenta.usuario) === n(cuenta.usuario)) {
      persona = remitentePersona;
      pagadoPor = c.pagadoPor;
    }
  }
  const confirmado = !!remitentePersona || porNombre(enUnidad).length > 0;
  const enviadoPorOtro = !!remitente && tel(persona) !== remitente;
  return { ok: true, persona, cuenta, via: 'unidad', confirmado, enviadoPorOtro, pagadoPor };
}

export function identificarPagador(params: {
  usuarios: UsuarioWsp[];
  conjunto: string;
  parseado: PagoWspParseado;
  telefonoRemitente?: string;
  /** Texto del mensaje (para confirmar por el nombre escrito). */
  texto?: string;
}): ResultadoMatch {
  const conj = n(params.conjunto);
  const delConjunto = params.usuarios.filter((u) => n(u.conjunto) === conj && n(u.usuario));
  const remitente = normTelefono(params.telefonoRemitente);
  const id = params.parseado.identificador;
  // Sin usuario/documento/teléfono escritos pero con la unidad: se busca por la unidad.
  if (!id && params.parseado.unidad?.length) {
    return porUnidad({ usuarios: params.usuarios, delConjunto, unidad: params.parseado.unidad, remitente, texto: params.texto });
  }

  let candidatos: UsuarioWsp[] = [];
  let via: 'usuario' | 'documento' | 'telefono' | 'remitente' = 'remitente';
  if (id) {
    const v = id.valor;
    if (id.tipo === 'usuario') {
      candidatos = delConjunto.filter((u) => n(u.usuario) === n(v));
      via = 'usuario';
    } else if (id.tipo === 'documento') {
      candidatos = delConjunto.filter((u) => doc(u) && doc(u) === v.replace(/\D/g, ''));
      via = 'documento';
    } else if (id.tipo === 'telefono') {
      candidatos = delConjunto.filter((u) => tel(u) && tel(u) === normTelefono(v));
      via = 'telefono';
    } else {
      // Número sin etiqueta: puede ser teléfono o documento.
      const porTel = delConjunto.filter((u) => tel(u) && tel(u) === normTelefono(v));
      const porDoc = delConjunto.filter((u) => doc(u) && doc(u) === v);
      const distintos = new Set([...porTel, ...porDoc].map((u) => n(u.usuario)));
      if (distintos.size > 1) return { ok: false, motivo: 'ambiguo' };
      candidatos = porTel.length ? porTel : porDoc;
      via = porTel.length ? 'telefono' : 'documento';
    }
  } else {
    if (!remitente) return { ok: false, motivo: 'sin_identificador' };
    candidatos = delConjunto.filter((u) => tel(u) && tel(u) === remitente);
  }

  // Varias cuentas con el mismo teléfono (p. ej. dos unidades): preferir las que tienen cartera.
  if (candidatos.length > 1) {
    const conCartera = candidatos.filter((u) => tieneCartera(u.rol));
    if (conCartera.length === 1) candidatos = conCartera;
  }
  if (candidatos.length === 0) return { ok: false, motivo: id ? 'no_encontrado' : 'sin_identificador' };
  if (candidatos.length > 1) return { ok: false, motivo: 'ambiguo' };

  const persona = candidatos[0];
  const c = cuentaDe(persona, params.usuarios);
  if (!c.ok) return c;
  const enviadoPorOtro = !!remitente && tel(persona) !== remitente;
  return { ok: true, persona, cuenta: c.cuenta, via, enviadoPorOtro, pagadoPor: c.pagadoPor };
}

/** Nombre corto para confirmar sin exponer datos: "Alex G." */
export function nombreCorto(nombre: unknown): string {
  const partes = String(nombre ?? '').trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return 'Propietario';
  return partes.length === 1 ? partes[0] : `${partes[0]} ${partes[1][0].toUpperCase()}.`;
}

/** Mensaje para el remitente cuando no se pudo identificar al propietario. */
export const MENSAJE_MATCH: Record<Exclude<ResultadoMatch, { ok: true }>['motivo'], string> = {
  sin_identificador:
    'No pude identificar a quién corresponde el pago. Escribe tu usuario, documento o teléfono, por ejemplo:\n#pago Usuario: tu_usuario',
  no_encontrado: 'No encontré ese usuario, documento o teléfono en el conjunto. Revisa el dato y vuelve a enviar el comprobante.',
  ambiguo: 'Ese dato coincide con más de una persona. Escribe también tu nombre o usa la etiqueta, por ejemplo:\n#pago Usuario: tu_usuario',
  sin_cartera: 'Esa cuenta no tiene cuotas de administración para pagar.',
  inquilino_sin_permiso: 'Tu propietario no te habilitó para pagar la administración. Pídele que lo active en GoPase.',
  unidad_no_encontrada: 'No encontré esa parcela o unidad en el conjunto. Revisa el número y vuelve a enviar el comprobante, por ejemplo: Parcela 16B – diciembre.',
};
