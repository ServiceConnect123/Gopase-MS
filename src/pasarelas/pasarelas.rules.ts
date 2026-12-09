/**
 * Pasarela de pagos de cada conjunto: reglas puras (sin red ni RTDB) para
 * poder probarlas.
 *
 * El conjunto conecta SU cuenta de ePayco, Wompi o Mercado Pago: los
 * propietarios pagan con PSE o tarjeta y la plata llega directo a la cuenta del
 * conjunto. Gopase solo crea el cobro con las credenciales del conjunto y marca
 * el pago como confirmado cuando la pasarela lo aprueba.
 */
import { createHash, timingSafeEqual } from 'crypto';

export type ProveedorPasarela = 'epayco' | 'wompi' | 'mercadopago';
export type ModoPasarela = 'prod' | 'test';

export const PROVEEDORES: ProveedorPasarela[] = ['epayco', 'wompi', 'mercadopago'];
export const NOMBRE_PROVEEDOR: Record<ProveedorPasarela, string> = {
  epayco: 'ePayco',
  wompi: 'Wompi',
  mercadopago: 'Mercado Pago',
};

/** Quita espacios y saltos de línea que suelen colarse al copiar y pegar. */
export const limpiarLlave = (s: unknown) => String(s ?? '').replace(/\s+/g, '');

/** Key segura para RTDB. */
export const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');

/** Últimos 4 caracteres, para mostrar "••••a1b2" sin revelar la llave. */
export const ultimos4 = (s: unknown) => {
  const v = String(s ?? '');
  return v.length >= 4 ? v.slice(-4) : '';
};

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function igualSeguro(a: string, b: string): boolean {
  const x = Buffer.from(String(a).toLowerCase());
  const y = Buffer.from(String(b).toLowerCase());
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// ePayco
// ---------------------------------------------------------------------------

export interface LlavesEpayco {
  customerId: string;
  publicKey: string;
  privateKey: string;
  pKey: string;
}

export function normalizarLlavesEpayco(raw: any): LlavesEpayco {
  return {
    customerId: limpiarLlave(raw?.customerId),
    publicKey: limpiarLlave(raw?.publicKey),
    privateKey: limpiarLlave(raw?.privateKey),
    pKey: limpiarLlave(raw?.pKey),
  };
}

export type Errores = Record<string, string>;

const LLAVE = /^[A-Za-z0-9]{20,64}$/;

/** Revisa el formato de cada llave de ePayco y dice en palabras simples qué falla. */
export function validarLlavesEpayco(ll: LlavesEpayco): { ok: boolean; errores: Errores } {
  const errores: Errores = {};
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

/** Firma oficial del aviso de ePayco: sha256(custId^pKey^ref^transactionId^amount^currency). */
export function firmaEpayco(d: {
  customerId: string; pKey: string; ref: string; transactionId: string; amount: string; currency: string;
}): string {
  return sha256(`${d.customerId}^${d.pKey}^${d.ref}^${d.transactionId}^${d.amount}^${d.currency}`);
}

export function firmaEpaycoValida(body: Record<string, any>, llaves: { customerId: string; pKey: string }): boolean {
  const recibida = String(body?.x_signature ?? '').trim();
  if (!recibida || !llaves.customerId || !llaves.pKey) return false;
  const esperada = firmaEpayco({
    customerId: llaves.customerId,
    pKey: llaves.pKey,
    ref: String(body?.x_ref_payco ?? ''),
    transactionId: String(body?.x_transaction_id ?? ''),
    amount: String(body?.x_amount ?? ''),
    currency: String(body?.x_currency_code ?? ''),
  });
  return igualSeguro(esperada, recibida);
}

// ---------------------------------------------------------------------------
// Wompi
// ---------------------------------------------------------------------------

export interface LlavesWompi {
  publicKey: string;
  privateKey: string;
  integrity: string;
  events: string;
}

export function normalizarLlavesWompi(raw: any): LlavesWompi {
  return {
    publicKey: limpiarLlave(raw?.publicKey),
    privateKey: limpiarLlave(raw?.privateKey),
    integrity: limpiarLlave(raw?.integrity),
    events: limpiarLlave(raw?.events),
  };
}

/** Ambiente según el prefijo de la llave pública (pub_prod_ / pub_test_). */
export const modoWompi = (publicKey: string): ModoPasarela => (/^pub_test_/.test(publicKey) ? 'test' : 'prod');

/**
 * Formato de las llaves de Wompi: cada una lleva el ambiente en su prefijo y
 * las cuatro deben ser del mismo ambiente (todas de producción o todas de prueba).
 */
export function validarLlavesWompi(ll: LlavesWompi): { ok: boolean; errores: Errores } {
  const errores: Errores = {};
  const amb = /^pub_(prod|test)_/.exec(ll.publicKey)?.[1];
  const revisar = (k: keyof LlavesWompi, nombre: string, prefijo: (a: string) => string) => {
    const v = ll[k];
    if (!v) { errores[k] = `Falta la ${nombre}.`; return; }
    const ok = (['prod', 'test'] as const).some((a) => v.startsWith(prefijo(a)) && v.length > prefijo(a).length + 8);
    if (!ok) { errores[k] = `La ${nombre} debe empezar por ${prefijo('prod')} (o ${prefijo('test')} en pruebas).`; return; }
    if (amb && !v.startsWith(prefijo(amb))) errores[k] = `La ${nombre} es de otro ambiente: usa todas de ${amb === 'prod' ? 'producción' : 'pruebas'}.`;
  };
  revisar('publicKey', 'llave pública', (a) => `pub_${a}_`);
  revisar('privateKey', 'llave privada', (a) => `prv_${a}_`);
  revisar('integrity', 'llave de integridad', (a) => `${a}_integrity_`);
  revisar('events', 'llave de eventos', (a) => `${a}_events_`);
  return { ok: Object.keys(errores).length === 0, errores };
}

/** Firma de integridad del Web Checkout: sha256(referencia + montoEnCentavos + moneda + secretoIntegridad). */
export function firmaIntegridadWompi(referencia: string, montoEnCentavos: number, moneda: string, integrity: string): string {
  return sha256(`${referencia}${montoEnCentavos}${moneda}${integrity}`);
}

/** Valor de una ruta "transaction.id" dentro de `data`. */
function valorRuta(data: any, ruta: string): string {
  const v = String(ruta).split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), data);
  return v == null ? '' : String(v);
}

/**
 * Valida el checksum de un evento de Wompi: valores de signature.properties
 * (dentro de data) + timestamp + secreto de eventos, en SHA-256.
 */
export function eventoWompiValido(body: any, events: string, headerChecksum?: string): boolean {
  const props: string[] = Array.isArray(body?.signature?.properties) ? body.signature.properties : [];
  const recibido = String(body?.signature?.checksum || headerChecksum || '').trim();
  const ts = body?.timestamp ?? body?.signature?.timestamp;
  if (!props.length || !recibido || ts == null || !events) return false;
  const cadena = props.map((p) => valorRuta(body?.data, p)).join('') + String(ts) + events;
  return igualSeguro(sha256(cadena), recibido);
}

// ---------------------------------------------------------------------------
// Mercado Pago (OAuth: el conjunto autoriza a Gopase desde Mercado Pago)
// ---------------------------------------------------------------------------

/** URL a la que se manda al administrador para autorizar a Gopase. */
export function urlAutorizacionMP(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', platform_id: 'mp', redirect_uri: redirectUri, state });
  return `https://auth.mercadopago.com.co/authorization?${q.toString()}`;
}

/** ¿Hay que renovar el permiso? (vence en menos de `dias` días). */
export function mpPorVencer(expiraEn: string | undefined, ahora = Date.now(), dias = 30): boolean {
  const t = new Date(String(expiraEn || '')).getTime();
  return !isNaN(t) && t - ahora < dias * 86_400_000;
}

// ---------------------------------------------------------------------------
// Verificación de un pago (común a las tres pasarelas)
// ---------------------------------------------------------------------------

/** Transacción según la pasarela, ya normalizada. */
export interface TxPasarela {
  /** Estado en minúsculas, tal como lo da la pasarela ('aceptada', 'approved', 'declined'…). */
  estado: string;
  monto: number;
  /** Cuenta que recibió el pago (ePayco: x_cust_id_cliente; Mercado Pago: collector_id). */
  customerId?: string;
  /** Conjunto, si la pasarela lo devuelve (ePayco: x_extra1). */
  extra1?: string;
  /** Factura / referencia del cobro (ePayco: x_extra2; Wompi: reference; MP: external_reference). */
  extra2?: string;
}
/** Nombre anterior, para el código de ePayco. */
export type TxEpayco = TxPasarela;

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

const RECHAZADOS = [
  'rechazada', 'fallida', 'cancelada', 'abandonada', 'reversada', 'expirada',
  'rejected', 'failed', 'declined', 'voided', 'error', 'cancelled', 'refunded', 'charged_back',
];
const ACEPTADOS = ['aceptada', 'accepted', 'aprobada', 'approved'];
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * Decide qué hacer con un cobro según lo que la pasarela dice de la transacción.
 * - invalido: la referencia no es de este cobro / conjunto / cuenta, o el monto
 *   es menor. No se toca nada.
 * - rechazar: no se pagó: los meses quedan libres de nuevo.
 * - esperar: sigue pendiente (PSE puede tardar): no se toca nada.
 * - confirmar: aprobada, del mismo cobro y por el monto completo.
 */
export function decidirPago(tx: TxPasarela, cobro: CobroPendiente, cuentaConjunto: string): DecisionPago {
  if (tx.extra1 && norm(tx.extra1) !== norm(cobro.conjuntoKey)) {
    return { accion: 'invalido', motivo: 'La referencia de pago es de otro conjunto.' };
  }
  if (tx.extra2 && norm(tx.extra2) !== norm(cobro.invoice)) {
    return { accion: 'invalido', motivo: 'La referencia de pago es de otro cobro.' };
  }
  if (tx.customerId && cuentaConjunto && norm(tx.customerId) !== norm(cuentaConjunto)) {
    return { accion: 'invalido', motivo: 'El pago no llegó a la cuenta del conjunto.' };
  }
  const estado = norm(tx.estado);
  if (RECHAZADOS.includes(estado)) return { accion: 'rechazar', motivo: `La pasarela reporta el pago como ${estado}.` };
  if (!ACEPTADOS.includes(estado)) return { accion: 'esperar', motivo: `El pago sigue ${estado || 'en proceso'} en la pasarela.` };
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
  /** ePayco: P_CUST_ID_CLIENTE. */
  customerId?: string;
  /** Llave pública (ePayco, Wompi o Mercado Pago). */
  publicKey?: string;
  /** Mercado Pago: user_id de la cuenta del conjunto (= collector_id de sus pagos). */
  cuentaId?: string;
  /** Mercado Pago: cuándo vence el permiso (se renueva solo). */
  expiraEn?: string;
  /** JSON cifrado con las llaves privadas del proveedor. */
  secretos?: string;
  ultimos4?: Record<string, string>;
  conectadaPor?: string;
  conectadaEn?: string;
  probadaEn?: string;
  historial?: Record<string, { accion: string; por: string; at: string }>;
}

const oculto = (u4?: string) => (u4 ? `••••••••${u4}` : '');
const recorte = (s?: string) => (s ? (s.length > 14 ? `${s.slice(0, 10)}…${ultimos4(s)}` : s) : '');

/** Datos guardados que ve el administrador, según el proveedor. Nunca llaves privadas. */
export function camposGuardados(r: RegistroPasarela): Array<{ label: string; valor: string }> {
  const u = r.ultimos4 || {};
  if (r.proveedor === 'wompi') {
    return [
      { label: 'Llave pública', valor: recorte(r.publicKey) },
      { label: 'Llave privada', valor: oculto(u.privateKey) },
      { label: 'Llave de integridad', valor: oculto(u.integrity) },
      { label: 'Llave de eventos', valor: oculto(u.events) },
    ];
  }
  if (r.proveedor === 'mercadopago') {
    return [
      { label: 'Cuenta de Mercado Pago', valor: r.cuentaId ? `ID ${r.cuentaId}` : '' },
      { label: 'Permiso', valor: 'Crear cobros' },
    ];
  }
  return [
    { label: 'ID de cliente', valor: r.customerId || '' },
    { label: 'Llave pública', valor: recorte(r.publicKey) },
    { label: 'Llave privada', valor: oculto(u.privateKey) },
    { label: 'Llave de firma', valor: oculto(u.pKey) },
  ];
}

/** Estado para la pantalla del administrador: nunca incluye llaves privadas. */
export function estadoParaAdmin(r: RegistroPasarela | null | undefined) {
  if (!r || !r.activa) {
    return { conectada: false, proveedor: r?.proveedor ?? null, modo: r?.modo ?? 'prod', campos: [], historial: historialOrdenado(r) };
  }
  return {
    conectada: true,
    proveedor: r.proveedor,
    modo: r.modo,
    campos: camposGuardados(r),
    expiraEn: r.expiraEn || '',
    conectadaPor: r.conectadaPor || '',
    conectadaEn: r.conectadaEn || '',
    probadaEn: r.probadaEn || '',
    historial: historialOrdenado(r),
  };
}

/** Lo que necesitan los propietarios: si pueden pagar en línea. Solo en producción. */
export function estadoPublico(r: RegistroPasarela | null | undefined) {
  const activa = !!r && r.activa && r.modo === 'prod' && !!r.secretos;
  return { activa, proveedor: activa ? r!.proveedor : null };
}

function historialOrdenado(r: RegistroPasarela | null | undefined) {
  return Object.values(r?.historial || {})
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 10);
}
