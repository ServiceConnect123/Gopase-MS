/**
 * Aviso al administrador de cada pago NUEVO por confirmar.
 *
 * Antes se mandaba un resumen diario con el conteo de TODOS los registros en
 * estado "Pendiente" del conjunto ("tienes 13 pagos pendientes"): contaba un
 * registro por mes pagado y arrastraba pendientes viejos, así que no coincidía
 * con "Por confirmar" de la app. Ahora se avisa cada pago nuevo, una sola vez,
 * diciendo de quién es, qué meses y cuánto, con el enlace a Pagos.
 *
 * Funciones puras (sin Firebase ni WhatsApp) para poder probarlas.
 */

export interface PagoPendiente {
  id: string;
  usuario: string;
  nombre?: string;
  unidad?: string;
  concepto: string;
  valor: string;
  /** ISO de creación del registro; vacío en pagos antiguos. */
  createdAt?: string;
}

/** Solo se avisan pagos registrados en esta ventana (los viejos no se avisan). */
export const VENTANA_AVISO_MS = 3 * 24 * 60 * 60 * 1000;

/** Pagos por avisar: aún no avisados y creados dentro de la ventana. */
export function pagosParaAvisar(pendientes: PagoPendiente[], avisados: Set<string>, ahora = Date.now(), ventanaMs = VENTANA_AVISO_MS): PagoPendiente[] {
  return (pendientes || []).filter((p) => {
    if (!p?.id || avisados.has(p.id)) return false;
    const t = Date.parse(String(p.createdAt || ''));
    return Number.isFinite(t) && ahora - t <= ventanaMs && t <= ahora + 60_000;
  });
}

const pesos = (n: number) => '$' + Math.round(Number(n) || 0).toLocaleString('es-CO');
/** Pesos sin decimales: "60.000", "$60,000" y 60000 valen lo mismo. */
const valorNum = (v: unknown) => (typeof v === 'number' ? v : Number(String(v ?? '').replace(/[^\d]/g, ''))) || 0;

/** Agrupa por propietario: un renglón por persona con sus meses y el total. */
export function agruparPorPropietario(pagos: PagoPendiente[]): Array<{ usuario: string; nombre: string; unidad: string; conceptos: string[]; total: number }> {
  const m = new Map<string, { usuario: string; nombre: string; unidad: string; conceptos: string[]; total: number }>();
  for (const p of pagos) {
    const k = String(p.usuario || '').toLowerCase();
    const g = m.get(k) || { usuario: p.usuario, nombre: String(p.nombre || p.usuario || '').trim(), unidad: String(p.unidad || '').trim(), conceptos: [], total: 0 };
    const c = String(p.concepto || '').trim();
    if (c && !g.conceptos.includes(c)) g.conceptos.push(c);
    g.total += valorNum(p.valor);
    m.set(k, g);
  }
  return [...m.values()];
}

export function mensajeAvisoPagos(op: { adminNombre?: string; conjunto: string; pagos: PagoPendiente[]; url: string }): string {
  const grupos = agruparPorPropietario(op.pagos);
  const saludo = op.adminNombre ? `Hola ${String(op.adminNombre).split(/\s+/)[0]}, ` : 'Hola, ';
  const intro =
    grupos.length === 1
      ? `${saludo}se registró un pago por confirmar en *${op.conjunto}*:`
      : `${saludo}se registraron ${grupos.length} pagos por confirmar en *${op.conjunto}*:`;
  const lineas = grupos.map((g) => {
    const quien = `*${g.nombre}*${g.unidad ? ` (${g.unidad})` : ''}`;
    const que = g.conceptos.length ? ` · ${g.conceptos.join(', ')}` : '';
    const cuanto = g.total > 0 ? ` · ${pesos(g.total)}` : '';
    return `• ${quien}${que}${cuanto}`;
  });
  return `${intro}\n\n${lineas.join('\n')}\n\nRevísalo y confírmalo aquí: ${op.url}`;
}
