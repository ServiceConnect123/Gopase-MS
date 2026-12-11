/**
 * Filtros de GET /payments/list para no mandar todos los pagos cuando la
 * pantalla solo necesita una parte (Inicio y campana de notificaciones).
 */
const POR_CONFIRMAR = ['pendiente', 'procesando'];

const ms = (s: string): number => {
  if (!s) return 0;
  const d = new Date(s.includes('T') || s.includes(' ') ? s : `${s}T00:00:00`);
  return isNaN(d.getTime()) ? 0 : d.getTime();
};

export function filtrarListaPagos(
  pagos: any[],
  f: { estado?: string; recientesDias?: number },
  ahora = Date.now(),
): any[] {
  let out = Array.isArray(pagos) ? pagos : [];
  if (f.estado === 'por_confirmar') {
    out = out.filter((x) => POR_CONFIRMAR.includes(String(x?.estado ?? x?.dato_6 ?? '').trim().toLowerCase()));
  }
  const dias = Number(f.recientesDias);
  if (Number.isFinite(dias) && dias > 0) {
    const max = dias * 24 * 3600 * 1000;
    // Igual que la campana: sin fecha se queda; con fecha, solo si es reciente.
    out = out.filter((x) => {
      const fecha = String(x?.fecha ?? x?.dato_5 ?? '');
      return !fecha || ahora - ms(fecha) <= max;
    });
  }
  return out;
}
