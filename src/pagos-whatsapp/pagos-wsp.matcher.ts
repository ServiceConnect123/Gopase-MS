import { esInquilino, estadoInquilino, tieneCartera } from '../tenants/tenant-rules';
import { PagoWspParseado, normTelefono } from './pagos-wsp.parser';

/**
 * Identifica a quién corresponde un pago enviado por WhatsApp, dentro del
 * conjunto del número vinculado: por el usuario o el teléfono escritos en el
 * mensaje o, si no escribió ninguno, por el teléfono que lo envía.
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
      via: 'usuario' | 'telefono' | 'remitente';
      /** El que envía no es el titular identificado. */
      enviadoPorOtro: boolean;
      pagadoPor: { usuario: string; nombre: string; rol: string } | null;
    }
  | { ok: false; motivo: 'sin_identificador' | 'no_encontrado' | 'ambiguo' | 'sin_cartera' | 'inquilino_sin_permiso' | 'documento_no_valido' };

const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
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

/**
 * Solo se identifica por el USUARIO escrito o por un TELÉFONO (escrito o el
 * que envía). La unidad escrita ("parcela 63") nunca basta: los números de
 * parcela se repiten entre sectores (Villa Mayra 2 y 3) y cualquiera puede
 * escribir uno, así que asignaba pagos a quien no era. El documento tampoco
 * se acepta: en el grupo expone la cédula de la persona.
 */
export function identificarPagador(params: {
  usuarios: UsuarioWsp[];
  conjunto: string;
  parseado: PagoWspParseado;
  telefonoRemitente?: string;
  /** Texto del mensaje (sin uso para identificar; se conserva por compatibilidad). */
  texto?: string;
}): ResultadoMatch {
  const conj = n(params.conjunto);
  const delConjunto = params.usuarios.filter((u) => n(u.conjunto) === conj && n(u.usuario));
  const remitente = normTelefono(params.telefonoRemitente);
  const id = params.parseado.identificador;

  let candidatos: UsuarioWsp[] = [];
  let via: 'usuario' | 'telefono' | 'remitente' = 'remitente';
  if (id?.tipo === 'documento') return { ok: false, motivo: 'documento_no_valido' };
  if (id) {
    const v = id.valor;
    if (id.tipo === 'usuario') {
      candidatos = delConjunto.filter((u) => n(u.usuario) === n(v));
      via = 'usuario';
    } else {
      // Teléfono escrito (con etiqueta o un número suelto): solo se compara con teléfonos.
      candidatos = delConjunto.filter((u) => tel(u) && tel(u) === normTelefono(v));
      via = 'telefono';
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
    'No pude identificar a quién corresponde el pago. Escribe tu usuario de GoPase o tu teléfono registrado, por ejemplo:\n#pago Usuario: tu_usuario',
  no_encontrado: 'No encontré ese usuario o teléfono en el conjunto. Revisa el dato y vuelve a enviar el comprobante.',
  ambiguo: 'Ese teléfono está registrado en más de una cuenta. Escribe tu usuario de GoPase, por ejemplo:\n#pago Usuario: tu_usuario',
  sin_cartera: 'Esa cuenta no tiene cuotas de administración para pagar.',
  inquilino_sin_permiso: 'Tu propietario no te habilitó para pagar la administración. Pídele que lo active en GoPase.',
  documento_no_valido:
    'Por seguridad ya no registramos pagos con el número de documento. Escribe tu usuario de GoPase o tu teléfono registrado, por ejemplo:\n#pago Usuario: tu_usuario',
};
