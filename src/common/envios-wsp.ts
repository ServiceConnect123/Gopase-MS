/**
 * Envíos automáticos y masivos por WhatsApp (decisión del 17 dic 2026,
 * refactor de diseño de GoPase).
 *
 * Solo se envía, a mano y a una persona a la vez, el comprobante (recibo) de
 * un pago confirmado → POST /notifications/send-receipt. Las credenciales ya
 * no se envían desde la administración (18 dic 2026): se usa «Generar acceso
 * temporal». El propietario aún puede enviar el acceso a su inquilino.
 *
 * Todo lo demás queda apagado: recordatorios de mora (cron y masivos),
 * recordatorios de cobros extra, el aviso de pagos pendientes al admin, la
 * difusión de noticias y avisos, las respuestas e inducción de pagos por
 * WhatsApp, el envío de accesos al crear o aprobar un usuario y el aviso del
 * caso de soporte al administrador, y el recibo automático tras un pago por
 * pasarela (queda en la app y la administración lo puede enviar a mano).
 *
 * El código no se borra: con WSP_ENVIOS_AUTOMATICOS=true vuelve a funcionar
 * como antes (por ejemplo, para pruebas).
 */
export function enviosAutomaticosActivos(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.WSP_ENVIOS_AUTOMATICOS || '').trim().toLowerCase() === 'true';
}

export const MENSAJE_ENVIOS_DESACTIVADOS =
  'Los envíos masivos y automáticos por WhatsApp están desactivados. Solo se envían, a mano y a una persona, el comprobante de un pago y las credenciales de acceso.';
