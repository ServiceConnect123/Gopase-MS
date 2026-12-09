/**
 * Pasarela de pagos de cada conjunto: reglas puras (sin red ni RTDB) para
 * poder probarlas.
 *
 * El conjunto conecta SU cuenta de ePayco: los propietarios pagan con PSE o
 * tarjeta y la plata llega directo a la cuenta del conjunto. Gopase solo crea
 * el cobro con las llaves del conjunto y marca el pago como confirmado cuando
 * ePayco lo aprueba.
 */
import { createHash, timingSafeEqual } from 'crypto';

export type ProveedorPasarela = 'epayco' | 'wompi' | 'mercadopago';
export type ModoPasarela = 'prod' | 'test';

/** Proveedores que ya se pueden conectar. Wompi y Mercado Pago vienen después. */
export const PROVEEDORES_DISPONIBLES: ProveedorPasarela[] = ['epayco'];

export interface LlavesEpayco {
  customerId: string;
  publicKey: string;
  privateKey: string;
  pKey: string;
}

/** Quita espacios y saltos de línea que suelen colarse al copiar y pegar. */
export const limpiarLlave = (s: unknown) => String(s ?? '').replace(/\s+/g, '');

export function normalizarLlavesEpayco(raw: any): LlavesEpayco {
  return {
    customerId: limpiarLlave(raw?.customerId),
    publicKey: limpiarLlave(raw?.publicKey),
    privateKey: limpiarLlave(raw?.privateKey),
    pKey: limpiarLlave(raw?.pKey),
  };
}

export type ErroresLlaves = Partial<Record<keyof LlavesEpayco, string>>;

const LLAVE = /^[A-Za-z0-9]{20,64}$/;

/** Revisa el formato de cada llave de ePayco y dice en palabras simples qué falla. */
export function validarLlavesEpayco(ll: LlavesEpayco): { ok: boolean; errores: ErroresLlaves } {
  const errores: ErroresLlaves = {};
  if (!ll.customerId) errores.customerId = 'Falta el ID de cliente.';
  else if (!/^\d{3,12}$/.test(ll.customerId)) errores.customerId = 'El ID de cliente son solo números (P_CUST_ID_CLIENTE).';
  const revisar = (k: keyof LlavesEpayco, nombre: string) => {
    const v = ll[k];
    if (!v) errores[k] = `Falta la ${nombre}.`;
    else if (!LLAVE.test(v)) errores[k] = `La ${nombre} no tiene el formato esperado: revisa que la copiaste completa.`;
  };
  revisar('publicKey', 'llave pública');
  revisar('privateKey', 'llave privada');
  revisar('pKey', 'llave de firma (P_KEY)');
  if (!errores.publicKey && !errores.privateKey && ll.publicKey === ll.privateKey) {
    errores.privateKey = 'La llave privada no puede ser igual a la pública.';
  }
  return { ok: Object.keys(errores).length === 0, errores };
}

/** Últimos 4 caracteres, para mostrar "••••a1b2" sin revelar la llave. */
export const ultimos4 = (s: unknown) => {
  const v = String(s ?? '');
  return v.length >= 4 ? v.slice(-4) : '';
};

/** Key segura para RTDB. */
export const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');

// ---------------------------------------------------------------------------
// Firma del webhook de ePayco
// ---------------------------------------------------------------------------

/** Firma oficial: sha256(custId^pKey^ref^transactionId^amount^currency). */
export function firmaEpayco(d: {
  customerId: string; pKey: string; ref: string; transactionId: string; amount: string; currency: string;
}): string {
  return createHash('sha256')
    .update(`${d.customerId}^${d.pKey}^${d.ref}^${d.transactionId}^${d.amount}^${d.currency}`)
    .digest('hex');
}

export function firmaEpaycoValida(
  body: Record<string, any>,
  llaves: { customerId: string; pKey: string },
): boolean {
  const recibida = String(body?.x_signature ?? '').trim().toLowerCase();
  if (!recibida || !llaves.customerId || !llaves.pKey) return false;
  const esperada = firmaEpayco({
    customerId: llaves.customerId,
    pKey: llaves.pKey,
    ref: String(body?.x_ref_payco ?? ''),
    transactionId: String(body?.x_transaction_id ?? ''),
    amount: String(body?.x_amount ?? ''),
    currency: String(body?.x_currency_code ?? ''),
  });
  const a = Buffer.from(esperada);
  const b = Buffer.from(recibida);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Verificación de un pago
// ---------------------------------------------------------------------------

/** Lo que devuelve la API de validación de ePayco, ya normalizado. */
export interface TxEpayco {
  /** 'aceptada' | 'rechazada' | 'pendiente' | 'fallida' | ... en minúsculas. */
  estado: string;
  monto: number;
  /** x_cust_id_cliente: el comercio que recibió el pago (si ePayco lo envía). */
  customerId?: string;
  /** x_extra1 = conjunto, x_extra2 = factura del cobro (los fija Gopase). */
  extra1?: string;
  extra2?: string;
}

export interface CobroPendiente {
  conjuntoKey: string;
  invoice: string;
  monto: number;
}

export type DecisionPago =
  | { accion: 'confirmar' }
  | { accion: 'rechazar'; motivo: string }
  | { accion: 'esperar'; motivo: string }
  | { accion: 'invalido'; motivo: string };

const RECHAZADOS = ['rechazada', 'fallida', 'cancelada', 'abandonada', 'reversada', 'expirada', 'rejected', 'failed'];
const ACEPTADOS = ['aceptada', 'accepted', 'aprobada', 'approved'];
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * Decide qué hacer con un cobro según lo que ePayco dice de la transacción.
 * - invalido: la referencia no es de este cobro / conjunto / comercio, o el
 *   monto es menor. No se toca nada.
 * - rechazar: ePayco dice que no se pagó: los meses quedan libres de nuevo.
 * - esperar: sigue pendiente (PSE puede tardar): no se toca nada.
 * - confirmar: aceptada, del mismo cobro y por el monto completo.
 */
export function decidirPago(tx: TxEpayco, cobro: CobroPendiente, customerIdConjunto: string): DecisionPago {
  if (tx.extra1 && norm(tx.extra1) !== norm(cobro.conjuntoKey)) {
    return { accion: 'invalido', motivo: 'La referencia de pago es de otro conjunto.' };
  }
  if (tx.extra2 && norm(tx.extra2) !== norm(cobro.invoice)) {
    return { accion: 'invalido', motivo: 'La referencia de pago es de otro cobro.' };
  }
  if (tx.customerId && customerIdConjunto && norm(tx.customerId) !== norm(customerIdConjunto)) {
    return { accion: 'invalido', motivo: 'El pago no llegó a la cuenta de ePayco del conjunto.' };
  }
  const estado = norm(tx.estado);
  if (RECHAZADOS.includes(estado)) return { accion: 'rechazar', motivo: `ePayco reporta el pago como ${estado}.` };
  if (!ACEPTADOS.includes(estado)) return { accion: 'esperar', motivo: `El pago sigue ${estado || 'en proceso'} en ePayco.` };
  if (Number(tx.monto || 0) + 0.5 < Number(cobro.monto || 0)) {
    return { accion: 'invalido', motivo: 'El monto pagado es menor al del cobro.' };
  }
  return { accion: 'confirmar' };
}

// ---------------------------------------------------------------------------
// Lo que ve cada quien
// ---------------------------------------------------------------------------

export interface RegistroPasarela {
  proveedor: ProveedorPasarela;
  modo: ModoPasarela;
  activa: boolean;
  customerId?: string;
  publicKey?: string;
  /** JSON cifrado con { privateKey, pKey }. */
  secretos?: string;
  ultimos4?: { privateKey?: string; pKey?: string };
  conectadaPor?: string;
  conectadaEn?: string;
  probadaEn?: string;
  historial?: Record<string, { accion: string; por: string; at: string }>;
}

/** Estado para la pantalla del administrador: nunca incluye llaves privadas. */
export function estadoParaAdmin(r: RegistroPasarela | null | undefined) {
  if (!r || !r.activa) {
    return { conectada: false, proveedor: r?.proveedor ?? null, modo: r?.modo ?? 'prod', historial: historialOrdenado(r) };
  }
  return {
    conectada: true,
    proveedor: r.proveedor,
    modo: r.modo,
    customerId: r.customerId || '',
    publicKey: r.publicKey ? `${r.publicKey.slice(0, 6)}…${ultimos4(r.publicKey)}` : '',
    privateKey: r.ultimos4?.privateKey ? `••••••••${r.ultimos4.privateKey}` : '',
    pKey: r.ultimos4?.pKey ? `••••••••${r.ultimos4.pKey}` : '',
    conectadaPor: r.conectadaPor || '',
    conectadaEn: r.conectadaEn || '',
    probadaEn: r.probadaEn || '',
    historial: historialOrdenado(r),
  };
}

/** Lo que necesitan los propietarios: si pueden pagar en línea. Solo en producción. */
export function estadoPublico(r: RegistroPasarela | null | undefined) {
  const activa = !!r && r.activa && r.modo === 'prod' && !!r.secretos && !!r.publicKey;
  return { activa, proveedor: activa ? r!.proveedor : null };
}

function historialOrdenado(r: RegistroPasarela | null | undefined) {
  return Object.values(r?.historial || {})
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 10);
}
