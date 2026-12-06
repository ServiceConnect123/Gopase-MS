/**
 * Estado de la pasarela ePayco para la consola del superadmin: último pago que
 * entró por ePayco, última notificación (webhook) recibida y cuántos conjuntos
 * la usan. Reglas puras sobre las facturas (mirror/facturas).
 */

export interface UltimoWebhook {
  ts: number;
  /** 'ok' | 'rechazado' | 'ignorado' | 'error' */
  resultado: string;
}

export interface EstadoPasarela {
  /** ms epoch del último pago confirmado por ePayco (null si nunca). */
  ultimoPago: number | null;
  /** Conjuntos distintos con al menos un pago por ePayco en los últimos 90 días. */
  conjuntosUsan: number;
  /** Pagos por ePayco confirmados en los últimos 30 días. */
  pagos30d: number;
  ultimoWebhook: UltimoWebhook | null;
}

const DIA = 86_400_000;

/** ¿La factura entró por ePayco? (las crea el confirm del frontend o el webhook). */
export function esPagoEpayco(f: any): boolean {
  const c = String(f?.concepto || '');
  const r = String(f?.revisadoPor || '');
  return /epayco/i.test(c) || /^epayco/i.test(r);
}

function fechaFactura(f: any): number {
  for (const k of ['revisadoEn', 'creadoEn', 'fecha']) {
    const t = Date.parse(String(f?.[k] || ''));
    if (Number.isFinite(t)) return t;
  }
  const n = Number(f?.id);
  return Number.isFinite(n) && n > 1e12 ? n : 0;
}

export function estadoPasarela(facturas: any[], ultimoWebhook: unknown, ahora = Date.now()): EstadoPasarela {
  const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
  let ultimoPago = 0;
  let pagos30d = 0;
  const conjuntos = new Set<string>();
  for (const f of Array.isArray(facturas) ? facturas : []) {
    if (!esPagoEpayco(f) || String(f?.estado || '') !== 'confirmada') continue;
    const t = fechaFactura(f);
    if (t > ultimoPago) ultimoPago = t;
    if (t && ahora - t <= 30 * DIA) pagos30d++;
    if (t && ahora - t <= 90 * DIA && norm(f.conjunto)) conjuntos.add(norm(f.conjunto));
  }
  const w = ultimoWebhook as any;
  const wOk = w && Number.isFinite(Number(w.ts)) && Number(w.ts) > 0;
  return {
    ultimoPago: ultimoPago || null,
    conjuntosUsan: conjuntos.size,
    pagos30d,
    ultimoWebhook: wOk ? { ts: Number(w.ts), resultado: String(w.resultado || 'ok') } : null,
  };
}
