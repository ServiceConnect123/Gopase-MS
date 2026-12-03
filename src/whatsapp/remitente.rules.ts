/**
 * Desde qué número sale cada mensaje de WhatsApp.
 *
 * - 'gopase': mensajes de la plataforma (datos de acceso, registro rechazado,
 *   resumen diario de pagos por aprobar al administrador). Salen por el número
 *   global de GoPase; si no está conectado, por el del conjunto para no perderlos.
 * - 'conjunto': la administración hablando con UN residente (recibo, rechazo de
 *   pago, cuota de acuerdo, estadías, respuestas a pagos). Salen por el número
 *   del conjunto; si no está vinculado, por el de GoPase.
 * - 'soloGopase': envíos masivos de la plataforma (usuario y clave a todo el
 *   conjunto). SOLO por el número global de GoPase.
 * - 'soloConjunto': envíos masivos del conjunto (recordatorios de mora,
 *   noticias). SOLO por el número del conjunto: nunca por el de GoPase (el
 *   residente no reconocería el cobro y se arriesga el bloqueo del número global).
 *
 * Función pura para poder probarla.
 */
export type CanalWsp = 'gopase' | 'conjunto' | 'soloConjunto' | 'soloGopase';

export const CLAVE_GOPASE = '__default__';

/** Claves de sesión a probar, en orden, para un conjunto (ya normalizado) y un canal. */
export function sesionesCandidatas(conjuntoKey: string, canal: CanalWsp = 'conjunto'): string[] {
  const propia = String(conjuntoKey || '').trim().toLowerCase() || CLAVE_GOPASE;
  const tienePropia = propia !== CLAVE_GOPASE;
  if (canal === 'soloConjunto') return tienePropia ? [propia] : [];
  if (canal === 'soloGopase') return [CLAVE_GOPASE];
  if (canal === 'gopase') return tienePropia ? [CLAVE_GOPASE, propia] : [CLAVE_GOPASE];
  return tienePropia ? [propia, CLAVE_GOPASE] : [CLAVE_GOPASE];
}
