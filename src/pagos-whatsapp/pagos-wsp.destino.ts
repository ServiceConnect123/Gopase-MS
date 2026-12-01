/**
 * Filtro de destino de los pagos por WhatsApp: solo se procesan comprobantes
 * cuyo DESTINO es la llave Bre-B o una cuenta de recaudo del conjunto.
 * Recibe el análisis de la IA (analyzeReceipt con validarDestino) o null si no
 * hubo lectura. Función pura para poder probarla.
 */
export type FiltroDestino =
  | { ok: true }
  | { ok: false; motivo: string; respuesta: string };

export function filtroDestino(an: any): FiltroDestino {
  if (!an) {
    return {
      ok: false,
      motivo: 'sin_verificar',
      respuesta:
        'No pude leer el comprobante para verificar que el pago sea a la cuenta del conjunto, así que no lo registré. Regístralo en la app o avísale a la administración.',
    };
  }
  if (an.esComprobante === false) {
    return {
      ok: false,
      motivo: `no_es_comprobante${an.motivo ? `: ${String(an.motivo).slice(0, 120)}` : ''}`,
      respuesta: 'La imagen no parece un comprobante de pago. Envía la *captura de la transferencia*.',
    };
  }
  if (!an.checkedDestinatario) {
    return {
      ok: false,
      motivo: 'sin_cuenta_configurada',
      respuesta:
        'El conjunto aún no tiene configurada su llave Bre-B o cuenta de recaudo, así que no puedo verificar el pago. Avísale a la administración.',
    };
  }
  if (!an.destinatarioCorrecto) {
    return {
      ok: false,
      motivo: 'destino_distinto',
      respuesta: 'Este comprobante no es a la llave o cuenta del conjunto, así que no lo registré. Si es un error, avísale a la administración.',
    };
  }
  return { ok: true };
}
