/**
 * Índice en memoria de pagos y usuarios POR CONJUNTO y POR USUARIO.
 *
 * Antes cada consulta recorría los pagos de TODOS los conjuntos y filtraba
 * después (y reconstruía el índice usuario -> pagos en cada petición). Ahora el
 * índice se arma una sola vez por versión de los datos (ver PaymentsService
 * .indice) y cada consulta toca solo lo de su conjunto o su usuario.
 *
 * La pertenencia de un pago a un conjunto es EXACTAMENTE la de
 * `pagosDelConjunto` (pagos-conjunto.rules): manda el conjunto actual del dueño
 * del pago; solo si el dueño ya no existe se usa el `conjunto` guardado en el
 * pago. Así esta etapa no cambia ningún resultado; solo evita recorrer todo.
 */

const n = (s: unknown) => String(s ?? '').trim().toLowerCase();

export interface PagoIdx {
  usuario?: string;
  conjunto?: string;
}
export interface UsuarioIdx {
  usuario?: string;
  conjunto?: string;
}

export interface IndiceConjuntos<P extends PagoIdx, U extends UsuarioIdx> {
  /** Pagos por `usuario` exacto (misma clave que pagosDeUsuario). */
  porUsuario: Map<string, P[]>;
  /** Primer usuario con ese `usuario` exacto (como `usuarios.find`). */
  usuarioPorNombre: Map<string, U>;
  /** Usuarios por `conjunto` exacto. */
  usuariosPorConjunto: Map<string, U[]>;
  /** Posiciones (en `pagos`) de los pagos de dueños existentes, por conjunto exacto. */
  posPorConjunto: Map<string, number[]>;
  /** Posiciones de pagos cuyo dueño ya no existe, por conjunto del pago (normalizado). */
  posHuerfanos: Map<string, number[]>;
  pagos: P[];
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const arr = m.get(k);
  if (arr) arr.push(v);
  else m.set(k, [v]);
}

export function construirIndice<P extends PagoIdx, U extends UsuarioIdx>(
  pagos: P[],
  usuarios: U[],
): IndiceConjuntos<P, U> {
  const usuarioPorNombre = new Map<string, U>();
  const usuariosPorConjunto = new Map<string, U[]>();
  // usuario normalizado -> conjuntos (exactos) en los que aparece.
  const conjuntosDe = new Map<string, Set<string>>();
  for (const u of usuarios) {
    const nombre = String(u.usuario ?? '');
    if (!usuarioPorNombre.has(nombre)) usuarioPorNombre.set(nombre, u);
    const conj = u.conjunto || '';
    push(usuariosPorConjunto, conj, u);
    const k = n(u.usuario);
    let set = conjuntosDe.get(k);
    if (!set) conjuntosDe.set(k, (set = new Set()));
    set.add(conj);
  }

  const porUsuario = new Map<string, P[]>();
  const posPorConjunto = new Map<string, number[]>();
  const posHuerfanos = new Map<string, number[]>();
  pagos.forEach((p, i) => {
    push(porUsuario, p.usuario as string, p);
    const conjs = conjuntosDe.get(n(p.usuario));
    if (conjs) {
      for (const c of conjs) push(posPorConjunto, c, i);
    } else {
      const c = n(p.conjunto);
      if (c) push(posHuerfanos, c, i);
    }
  });

  return { porUsuario, usuarioPorNombre, usuariosPorConjunto, posPorConjunto, posHuerfanos, pagos };
}

/**
 * Pagos y usuarios de `conjunto`, en el MISMO orden en que estaban en la
 * colección (los listados y la detección de duplicados dependen del orden).
 * Devuelve arrays nuevos: el caller puede ordenarlos o filtrarlos.
 */
export function datosDeConjunto<P extends PagoIdx, U extends UsuarioIdx>(
  idx: IndiceConjuntos<P, U>,
  conjunto: string,
): { pagos: P[]; usuarios: U[] } {
  const a = idx.posPorConjunto.get(conjunto) || [];
  // Los huérfanos solo cuentan si el conjunto pedido no es vacío (igual que pagosDelConjunto).
  const b = n(conjunto) ? idx.posHuerfanos.get(n(conjunto)) || [] : [];
  const pagos: P[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const pos = j >= b.length || (i < a.length && a[i] < b[j]) ? a[i++] : b[j++];
    pagos.push(idx.pagos[pos]);
  }
  return { pagos, usuarios: (idx.usuariosPorConjunto.get(conjunto) || []).slice() };
}
