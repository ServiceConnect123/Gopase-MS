/**
 * Qué datos de OTROS usuarios ve cada rol en GET /users (OBS-07).
 *
 * Antes, cualquier usuario del conjunto recibía la lista completa con documento,
 * correo, celular y placas de todos (un propietario o vigilante que abría
 * /app/owners por URL veía la cédula de sus vecinos). Ahora:
 *
 *  - superAdmin, admin y roles personalizados (personal): todo, como antes.
 *  - Uno mismo, sus inquilinos (propietario) y su propietario (inquilino): todo.
 *  - Vigilante: nombre, unidad, rol, celular y placas (portería y talanqueras);
 *    sin documento ni correo.
 *  - Propietario e inquilino: nombre, unidad y rol de los demás; sin documento,
 *    correo, celular ni placas.
 *
 * Funciones puras (sin Firebase) para poder probarlas.
 */
import { esPersonal, esSuperAdmin } from '../auth/user-admin.rules';

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** Campos (y alias posicionales dato_n) que solo ve el personal. */
const PRIVADOS = [
  'email', 'dato_2',
  'docType', 'dato_6',
  'docNum', 'dato_7',
  'fechaIngreso', 'dato_13',
  'loginCon', 'etiquetas', 'inquilino', 'createdAt',
];
/** Además, ocultos para propietario e inquilino (el vigilante sí los ve). */
const PORTERIA = ['phone', 'dato_8', 'placa1', 'dato_11', 'placa2', 'dato_12'];

export interface ActorLista {
  uid: string;
  rol: string;
}

const propietarioDe = (u: any) => norm(u?.inquilino && typeof u.inquilino === 'object' ? u.inquilino.propietario : '');

/** true si el actor ve todos los datos del usuario `u`. */
function veTodo(actor: ActorLista, u: any, miPropietario: string): boolean {
  const yo = norm(actor.uid);
  const suyo = norm(u?.usuario ?? u?.id ?? u?.dato_1);
  if (!yo) return false;
  if (suyo === yo) return true; // uno mismo
  if (propietarioDe(u) === yo) return true; // mi inquilino
  if (miPropietario && suyo === miPropietario) return true; // mi propietario
  return false;
}

/**
 * Lista de usuarios con los campos que el actor puede ver. Si el actor es null
 * (guard JWT apagado, modo legado) no se filtra nada.
 */
export function usuariosVisiblesPara<T extends Record<string, any>>(actor: ActorLista | null, lista: T[]): T[] {
  if (!actor) return lista;
  if (esSuperAdmin(actor.rol) || esPersonal(actor.rol)) return lista;
  const ocultar = norm(actor.rol) === 'vigilante' ? PRIVADOS : [...PRIVADOS, ...PORTERIA];
  const yo = lista.find((u) => norm(u?.usuario ?? u?.id ?? u?.dato_1) === norm(actor.uid));
  const miPropietario = propietarioDe(yo);
  return lista.map((u) => {
    if (veTodo(actor, u, miPropietario)) return u;
    const copia: Record<string, any> = { ...u };
    for (const k of ocultar) if (k in copia) delete copia[k];
    return copia as T;
  });
}
