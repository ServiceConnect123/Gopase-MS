import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { FirebaseService } from '../firebase/firebase.service';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import { esPersonal } from '../auth/user-admin.rules';
import { assertConjuntoPermitido, esSuperAdmin } from '../auth/wsp-access.guard';
import { puedePagarPorCuenta } from '../tenants/tenant-rules';

/**
 * Autorización de los endpoints de PAGOS.
 *
 * Antes el alcance lo decidía el cliente (`?superAdmin=true` o un `conjunto`
 * vacío devolvían los pagos de TODOS los conjuntos) y las lecturas por
 * `username` o las escrituras por `:id` no validaban rol ni conjunto.
 *
 * Reglas (igual que el resto de helpers de auth): si no hay `req.user` (guard
 * JWT apagado, modo legado) no se restringe nada.
 */

const MIRROR_USERS = 'mirror/usuarios';
const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const rolDe = (req: any) => norm(req?.user?.rol);

export const esResidente = (rol: unknown) => ['propietario', 'inquilino'].includes(norm(rol));

export interface AlcancePagos {
  conjunto: string;
  isSuperAdmin: boolean;
}

async function perfilDe(firebase: FirebaseService, username: string): Promise<any | null> {
  if (!username || !firebase.isEnabled()) return null;
  const usuarios = (await firebase.liveVal<Record<string, any>>(MIRROR_USERS)) || {};
  return usuarios[safeKey(username)] ?? null;
}

/**
 * Alcance de una lectura agregada por conjunto (listas, resúmenes, reportes).
 * - superAdmin: debe indicar el conjunto (400 si no); nunca vista global.
 * - resto: SIEMPRE su propio conjunto; el flag `superAdmin` del cliente se ignora.
 * @param opts.soloPersonal   solo administración (admin o rol personalizado). Es
 *                            lo que usan las listas de pagos: portería no ve la
 *                            cartera (OBS-29); si el admin lo habilita, recibe
 *                            solo el estado, sin montos, por /guests/residentes.
 * @param opts.sinResidentes  prohíbe a propietario/inquilino; portería sí puede.
 */
export async function alcanceDePagos(
  req: any,
  firebase: FirebaseService,
  pedido: { conjunto?: string; superAdmin?: unknown },
  opts: { soloPersonal?: boolean; sinResidentes?: boolean } = {},
): Promise<AlcancePagos> {
  const conjunto = String(pedido.conjunto ?? '').trim();
  const flagSA = pedido.superAdmin === true || pedido.superAdmin === 'true';
  if (!req?.user) return { conjunto, isSuperAdmin: flagSA };
  // superAdmin: SIEMPRE sobre un conjunto concreto (ya no hay vista global de
  // "Todos los conjuntos"). Opera como la administración de ese conjunto.
  if (esSuperAdmin(req)) {
    if (!conjunto) throw new BadRequestException('Elige un conjunto para ver esta información.');
    return { conjunto, isSuperAdmin: false };
  }

  if (opts.soloPersonal && !esPersonal(req.user.rol)) {
    throw new ForbiddenException('Esta consulta solo la puede hacer la administración.');
  }
  if (opts.sinResidentes && esResidente(req.user.rol)) {
    throw new ForbiddenException('No tienes permiso para ver los pagos del conjunto.');
  }
  const propio = String((await conjuntoPropioDelRequest(req, firebase)) ?? '').trim();
  if (!propio) throw new ForbiddenException('Tu usuario no tiene conjunto.');
  if (conjunto) await assertConjuntoPermitido(req, firebase, conjunto);
  return { conjunto: conjunto || propio, isSuperAdmin: false };
}

/**
 * ¿Puede el usuario en sesión ver la cuenta de pagos de `username`?
 * - superAdmin: sí.
 * - propietario: solo la suya.
 * - inquilino: solo la de su propietario y si este le delegó el pago.
 * - personal/portería: solo cuentas de su conjunto.
 */
export async function assertPuedeVerCuenta(req: any, firebase: FirebaseService, username: string): Promise<void> {
  if (!req?.user || esSuperAdmin(req)) return;
  const u = String(username || '').trim();
  if (!u) throw new ForbiddenException('Falta el usuario.');
  const rol = rolDe(req);
  if (rol === 'propietario') {
    if (norm(req.user.sub) !== norm(u)) throw new ForbiddenException('Solo puedes consultar tus propios pagos.');
    return;
  }
  if (rol === 'inquilino') {
    const yo = await perfilDe(firebase, String(req.user.sub || ''));
    if (!puedePagarPorCuenta(yo, u)) {
      throw new ForbiddenException('El propietario no te ha delegado el pago de la administración.');
    }
    return;
  }
  const perfil = await perfilDe(firebase, u);
  await assertConjuntoPermitido(req, firebase, String(perfil?.conjunto ?? perfil?.conjuntoId ?? ''));
}

/**
 * Escrituras de administración sobre un pago existente (editar, eliminar,
 * aprobar/rechazar, marcar duplicado): solo personal del conjunto del pago o
 * superAdmin.
 */
export async function assertPuedeAdministrarPago(req: any, firebase: FirebaseService, pagoId: string): Promise<void> {
  if (!req?.user || esSuperAdmin(req)) return;
  if (!esPersonal(req.user.rol)) {
    throw new ForbiddenException('Esta acción solo la puede hacer la administración.');
  }
  const id = safeKey(pagoId);
  if (!id) throw new ForbiddenException('ID de pago requerido.');
  const pago = firebase.isEnabled()
    ? ((await firebase.liveVal<Record<string, any>>('mirror/pagos')) || {})[id]
    : null;
  if (!pago) throw new NotFoundException('El pago no existe.');
  const perfil = await perfilDe(firebase, String(pago.usuario || ''));
  const conjunto = String(perfil?.conjunto ?? perfil?.conjuntoId ?? pago.conjunto ?? '');
  await assertConjuntoPermitido(req, firebase, conjunto);
}
