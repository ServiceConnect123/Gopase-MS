/**
 * Partners (quienes venden GoPase) y sus comisiones. Reglas puras, sin Firebase.
 * Ver docs/propuesta-partners.md del proyecto.
 *
 *  - La comisión nace cuando se CONFIRMA una factura del plan del conjunto y es
 *    un porcentaje de lo pagado. El porcentaje se guarda en la comisión: cambiar
 *    el acuerdo no toca lo ya ganado.
 *  - Pago mensual: entra a la liquidación del mes del pago.
 *    Pago anual: queda «en espera» 30 días y entra a la del mes en que se cumplen.
 *  - Una liquidación solo se paga cuando el mes cerró (hora de Colombia).
 */

export const ESPERA_ANUAL_DIAS = 30;
export const RESERVA_DIAS = 60;
export const PORCENTAJE_DEFAULT = 30;
export const PORCENTAJE_MAX = 60;
/** Porcentaje después del primer año con la duración «baja10». */
export const PORCENTAJE_BAJA = 10;

/** siempre: mientras pague · baja10: 12 meses y después 10 % · doce: solo 12 meses. */
export const DURACIONES = ['siempre', 'baja10', 'doce'] as const;
export type Duracion = (typeof DURACIONES)[number];
export type EstadoPartner = 'activo' | 'pausado';
export type Ciclo = 'mensual' | 'anual';

export interface Comision {
  id: string;
  partnerId: string;
  conjuntoId: string;
  conjunto: string;
  facturaId: string;
  /** 'pago' o 'devolucion' (valor negativo). */
  tipo: 'pago' | 'devolucion';
  ciclo: Ciclo;
  base: number;
  porcentaje: number;
  valor: number;
  /** ISO del pago confirmado. */
  fecha: string;
  /** YYYY-MM-DD desde cuando se puede liquidar. */
  disponibleDesde: string;
  /** YYYY-MM de la liquidación en la que entra. */
  mes: string;
  /** true si el partner declaró que administra el conjunto y falta aprobarlo. */
  enRevision?: boolean;
  anulada?: boolean;
  /** Liquidación en la que se pagó. */
  liquidacionId?: string;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** Nombre comparable: sin tildes, signos ni espacios repetidos. */
export function normNombre(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function slug(raw: unknown): string {
  return normNombre(raw).replace(/ /g, '-').slice(0, 40).replace(/-+$/, '');
}

export const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');

/** Texto de una línea, sin caracteres de control. */
export function limpiar(raw: unknown, max: number): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function esMes(raw: unknown): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(raw ?? ''));
}

export function esUrlSegura(raw: unknown): boolean {
  try {
    const u = new URL(String(raw ?? ''));
    return u.protocol === 'https:' && u.hostname.includes('.');
  } catch {
    return false;
  }
}

/** YYYY-MM-DD en hora de Colombia (UTC-5, sin horario de verano). */
export function diaCO(d: Date): string {
  return new Date(d.getTime() - 5 * 3_600_000).toISOString().slice(0, 10);
}
export const mesCO = (d: Date) => diaCO(d).slice(0, 7);

export function sumarDias(dia: string, n: number): string {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Acuerdo válido o el motivo por el que no lo es. */
export function validarAcuerdo(dto: { porcentaje?: unknown; duracion?: unknown }):
  { ok: true; porcentaje: number; duracion: Duracion } | { ok: false; message: string } {
  const porcentaje = Number(dto?.porcentaje);
  if (!Number.isInteger(porcentaje) || porcentaje < 1 || porcentaje > PORCENTAJE_MAX) {
    return { ok: false, message: `La comisión debe ser un número entero entre 1 y ${PORCENTAJE_MAX} %.` };
  }
  const duracion = String(dto?.duracion ?? '') as Duracion;
  if (!DURACIONES.includes(duracion)) return { ok: false, message: 'Elige durante cuánto tiempo gana el partner.' };
  return { ok: true, porcentaje, duracion };
}

/** Meses que el conjunto ya le ha pagado con comisión a este partner. */
export function mesesPagados(previas: Comision[]): number {
  return previas
    .filter((c) => c.tipo === 'pago' && !c.anulada)
    .reduce((n, c) => n + (c.ciclo === 'anual' ? 12 : 1), 0);
}

/** Porcentaje que aplica al siguiente pago según el acuerdo y lo ya pagado. */
export function porcentajeAplicable(acuerdo: { porcentaje: number; duracion: Duracion }, previas: Comision[]): number {
  if (acuerdo.duracion === 'siempre' || mesesPagados(previas) < 12) return acuerdo.porcentaje;
  return acuerdo.duracion === 'baja10' ? Math.min(PORCENTAJE_BAJA, acuerdo.porcentaje) : 0;
}

export function crearComision(d: {
  facturaId: string; partnerId: string; conjuntoId: string; conjunto: string;
  base: number; ciclo: Ciclo; fecha: Date; porcentaje: number; enRevision?: boolean;
}): Comision {
  const dia = diaCO(d.fecha);
  const disponibleDesde = d.ciclo === 'anual' ? sumarDias(dia, ESPERA_ANUAL_DIAS) : dia;
  return {
    id: safeKey(d.facturaId),
    partnerId: d.partnerId,
    conjuntoId: d.conjuntoId,
    conjunto: d.conjunto,
    facturaId: d.facturaId,
    tipo: 'pago',
    ciclo: d.ciclo,
    base: Math.round(d.base),
    porcentaje: d.porcentaje,
    valor: Math.round((d.base * d.porcentaje) / 100),
    fecha: d.fecha.toISOString(),
    disponibleDesde,
    mes: disponibleDesde.slice(0, 7),
    ...(d.enRevision ? { enRevision: true } : {}),
  };
}

/**
 * Descuento por una devolución: el mismo porcentaje sobre lo devuelto. Si la
 * comisión aún no se pagó, se descuenta en su misma liquidación; si ya se pagó,
 * en la del mes actual.
 */
export function crearDevolucion(original: Comision, devueltoAntes: number, monto: unknown, ahora: Date):
  { ok: true; comision: Comision } | { ok: false; message: string } {
  if (original.tipo !== 'pago' || original.anulada) return { ok: false, message: 'Esa comisión no admite devoluciones.' };
  const m = Math.round(Number(monto));
  if (!Number.isFinite(m) || m <= 0) return { ok: false, message: 'Escribe cuánto se le devolvió al conjunto.' };
  if (m > original.base - devueltoAntes) return { ok: false, message: 'La devolución supera lo que pagó el conjunto.' };
  const hoy = diaCO(ahora);
  const pagada = !!original.liquidacionId;
  return {
    ok: true,
    comision: {
      ...original,
      id: `${original.id}_dev${ahora.getTime()}`,
      tipo: 'devolucion',
      base: -m,
      valor: -Math.round((m * original.porcentaje) / 100),
      fecha: ahora.toISOString(),
      disponibleDesde: pagada ? hoy : original.disponibleDesde,
      mes: pagada ? hoy.slice(0, 7) : original.mes,
      liquidacionId: undefined,
    },
  };
}

// -------------------------------------------------------------- liquidaciones

export const liquidacionId = (partnerId: string, mes: string) => `${safeKey(partnerId)}_${mes}`;

export type EstadoLiquidacion = 'abierta' | 'falta_soporte' | 'por_pagar' | 'pagada' | 'sin_saldo';

export interface Liquidacion {
  id: string;
  partnerId: string;
  mes: string;
  estado: EstadoLiquidacion;
  total: number;
  /** Suma de los descuentos por devoluciones (negativa o 0). */
  descuentos: number;
  retenciones: number;
  neto: number;
  items: Comision[];
  soporteUrl: string;
  comprobanteUrl: string;
  referencia: string;
  pagadaEn: string;
}

/**
 * Comisiones que entran a la liquidación de `mes`: las que quedaron pagadas en
 * ella o, si aún no se paga, las de ese mes. Un mes anterior sin pagar conserva
 * las suyas; solo si quedó en cero o en contra (devoluciones) pasa al siguiente.
 */
export function itemsDe(comisiones: Comision[], partnerId: string, mes: string, guardada?: any): Comision[] {
  const id = liquidacionId(partnerId, mes);
  const mias = comisiones.filter((c) => c.partnerId === partnerId && !c.anulada && !c.enRevision && c.valor !== 0);
  if (guardada?.pagadaEn) return mias.filter((c) => c.liquidacionId === id);
  const libres = mias.filter((c) => !c.liquidacionId && c.mes <= mes);
  let arrastre: Comision[] = [];
  for (const m of Array.from(new Set(libres.map((c) => c.mes))).filter((m) => m < mes).sort()) {
    const grupo = arrastre.concat(libres.filter((c) => c.mes === m));
    arrastre = grupo.reduce((n, c) => n + c.valor, 0) <= 0 ? grupo : [];
  }
  return arrastre.concat(libres.filter((c) => c.mes === mes));
}

export function armarLiquidacion(comisiones: Comision[], partnerId: string, mes: string, guardada: any, ahora: Date): Liquidacion {
  const items = itemsDe(comisiones, partnerId, mes, guardada).sort((a, b) => a.fecha.localeCompare(b.fecha));
  const total = items.reduce((n, c) => n + c.valor, 0);
  const pagada = !!guardada?.pagadaEn;
  const retenciones = pagada ? Number(guardada.retenciones) || 0 : 0;
  const soporteUrl = String(guardada?.soporteUrl ?? '');
  const estado: EstadoLiquidacion = pagada
    ? 'pagada'
    : mes >= mesCO(ahora) ? 'abierta'
    : total <= 0 ? 'sin_saldo'
    : soporteUrl ? 'por_pagar' : 'falta_soporte';
  return {
    id: liquidacionId(partnerId, mes),
    partnerId, mes, estado, total,
    descuentos: items.filter((c) => c.valor < 0).reduce((n, c) => n + c.valor, 0),
    retenciones,
    neto: total - retenciones,
    items,
    soporteUrl,
    comprobanteUrl: String(guardada?.comprobanteUrl ?? ''),
    referencia: String(guardada?.referencia ?? ''),
    pagadaEn: String(guardada?.pagadaEn ?? ''),
  };
}

/** Comisiones anuales que siguen en los 30 días de espera. */
export function enEspera(comisiones: Comision[], partnerId: string, ahora: Date): Comision[] {
  const hoy = diaCO(ahora);
  return comisiones.filter((c) => c.partnerId === partnerId && c.tipo === 'pago' && !c.anulada && !c.liquidacionId && c.disponibleDesde > hoy);
}

// ---------------------------------------------------------------- prospectos

export interface Prospecto {
  id: string;
  partnerId: string;
  nombre: string;
  ciudad: string;
  unidades: number;
  contacto: string;
  telefono: string;
  /** El partner administra el conjunto o trabaja en él. */
  conflicto: boolean;
  creadoEn: string;
  /** YYYY-MM-DD: último día de la reserva. */
  venceEl: string;
  /** Conjunto en el que se convirtió. */
  conjuntoId?: string;
}

export const reservado = (p: Prospecto, ahora: Date) => !p.conjuntoId && p.venceEl >= diaCO(ahora);

/** Reserva vigente para ese nombre (la más antigua gana). */
export function reservaDe(prospectos: Prospecto[], nombre: string, ahora: Date): Prospecto | null {
  const n = normNombre(nombre);
  return (
    prospectos
      .filter((p) => normNombre(p.nombre) === n && reservado(p, ahora))
      .sort((a, b) => a.creadoEn.localeCompare(b.creadoEn))[0] || null
  );
}

/**
 * A qué partner queda un conjunto nuevo: manda la reserva vigente; si no hay, el
 * enlace con el que se registró. Un partner pausado no recibe conjuntos nuevos.
 */
export function partnerParaConjunto(d: {
  nombre: string; codigo?: string; email?: string; telefono?: string;
  partners: any[]; prospectos: Prospecto[]; ahora: Date;
}): { partner: any; origen: 'prospecto' | 'enlace'; prospecto: Prospecto | null; conflicto: boolean } | null {
  const activo = (p: any) => !!p && p.estado !== 'pausado';
  const reserva = reservaDe(d.prospectos, d.nombre, d.ahora);
  const porReserva = reserva ? d.partners.find((p) => p.id === reserva.partnerId) : null;
  const codigo = norm(d.codigo);
  const porCodigo = codigo ? d.partners.find((p) => norm(p.codigo) === codigo) : null;
  const partner = activo(porReserva) ? porReserva : activo(porCodigo) ? porCodigo : null;
  if (!partner) return null;
  const deReserva = partner === porReserva;
  const tel = (s: unknown) => String(s ?? '').replace(/\D/g, '').slice(-10);
  const mismaPersona =
    (!!norm(d.email) && norm(d.email) === norm(partner.email)) ||
    (tel(d.telefono).length === 10 && tel(d.telefono) === tel(partner.telefono));
  return {
    partner,
    origen: deReserva ? 'prospecto' : 'enlace',
    prospecto: deReserva ? reserva : null,
    conflicto: mismaPersona || (deReserva && reserva!.conflicto),
  };
}

/** Rutas que puede usar el rol partner (todo lo demás responde 403). */
export function rutaPermitidaPartner(method: string, path: string): boolean {
  const p = '/' + String(path || '').split('?')[0].split('/').filter(Boolean).join('/');
  if (p === '/partner' || p.startsWith('/partner/')) return true;
  const m = String(method || 'GET').toUpperCase();
  if (m === 'OPTIONS') return true;
  if (p === '/auth/status' || p === '/auth/set-password') return true;
  return m === 'POST' && ['/drive/upload', '/audit/activity', '/profile/update'].includes(p);
}
