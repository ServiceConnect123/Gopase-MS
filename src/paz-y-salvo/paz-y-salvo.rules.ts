/**
 * Paz y salvo: reglas puras (sin Firebase) para poder probarlas.
 *
 * Quién puede recibirlo (todas se cumplen):
 *  - Administración al día con la regla única de mora (estado `al_dia`).
 *    «En revisión» (un mes con pago por confirmar) NO basta: un comprobante
 *    pendiente todavía no es un pago.
 *  - Ningún pago suyo por confirmar, de ningún tipo.
 *  - Sin acuerdo de pago activo (decisión de producto: con acuerdo no hay paz
 *    y salvo hasta terminar de pagarlo).
 *  - Cobros extra obligatorios sin cuotas vencidas ni en revisión.
 *
 * Cada certificado queda guardado con un código de verificación aleatorio y
 * un consecutivo por conjunto y año (PS-2026-0001).
 */

import { randomBytes } from 'crypto';
import { MESES_MORA } from '../payments/recordatorio-mora.rules';

export type MotivoNoElegible = 'mora' | 'en_revision' | 'por_confirmar' | 'acuerdo' | 'cobro_extra';

export interface EntradaElegibilidad {
  /** Estado de la regla única de mora (estado-cuenta.rules.ts). */
  estadoCuenta: string;
  mesesMora: number;
  /** Pagos del usuario en estado pendiente o procesando (cualquier concepto). */
  pagosPorConfirmar: number;
  /** Acuerdos de pago del usuario (cualquier estado). */
  acuerdos: Array<{ estado?: string }>;
  /** Cuotas de cobros extra obligatorios de la unidad. */
  cuotasExtra: Array<{ fondo: string; estado: string }>;
}

export interface Elegibilidad {
  elegible: boolean;
  motivos: Array<{ motivo: MotivoNoElegible; texto: string }>;
}

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

export function evaluarElegibilidad(e: EntradaElegibilidad): Elegibilidad {
  const motivos: Elegibilidad['motivos'] = [];
  if (e.estadoCuenta === 'en_mora' || e.estadoCuenta === 'acuerdo_vencido' || e.mesesMora > 0) {
    motivos.push({
      motivo: 'mora',
      texto: e.mesesMora > 0
        ? `Debes ${plural(e.mesesMora, 'mes', 'meses')} de administración.`
        : 'Tienes cuotas de administración vencidas.',
    });
  } else if (e.estadoCuenta === 'en_revision') {
    motivos.push({ motivo: 'en_revision', texto: 'Tienes un pago de administración por confirmar.' });
  }
  if (e.pagosPorConfirmar > 0 && !motivos.some((m) => m.motivo === 'en_revision')) {
    motivos.push({ motivo: 'por_confirmar', texto: `La administración aún no confirma ${plural(e.pagosPorConfirmar, 'pago', 'pagos')} tuyo${e.pagosPorConfirmar === 1 ? '' : 's'}.` });
  }
  if ((e.acuerdos || []).some((a) => String(a?.estado || '') === 'activo')) {
    motivos.push({ motivo: 'acuerdo', texto: 'Tienes un acuerdo de pago activo. El paz y salvo se expide al terminar de pagarlo.' });
  }
  const extra = (e.cuotasExtra || []).filter((c) => c.estado === 'vencida' || c.estado === 'revision');
  if (extra.length) {
    const fondos = Array.from(new Set(extra.map((c) => c.fondo))).join(', ');
    motivos.push({ motivo: 'cobro_extra', texto: `Tienes cuotas pendientes de ${fondos}.` });
  }
  return { elegible: motivos.length === 0, motivos };
}

/**
 * Último mes de administración pagado sin interrupciones, contando desde el
 * mes anterior al actual. `codigosPorAnio` son los códigos de la tira de meses
 * (p pagado, c por confirmar, m mora, d debe, n no aplica).
 * Devuelve el índice año*12+mes, o null si ningún mes está pagado.
 */
export function pagadoHasta(codigosPorAnio: Record<number, string>, actualIdx: number): number | null {
  const codigo = (idx: number) => String(codigosPorAnio[Math.floor(idx / 12)] || '').charAt(idx % 12);
  let ultimo: number | null = null;
  // Hacia atrás: el último pagado antes del mes actual (saltando los «no aplica»).
  for (let idx = actualIdx - 1; idx >= actualIdx - 24; idx--) {
    const c = codigo(idx);
    if (c === 'p') { ultimo = idx; break; }
    if (c !== 'n') break;
  }
  // Hacia adelante: meses pagados por adelantado, seguidos.
  for (let idx = actualIdx; idx <= actualIdx + 24; idx++) {
    if (codigo(idx) !== 'p') break;
    ultimo = idx;
  }
  return ultimo;
}

export const nombreMes = (idx: number) => `${MESES_MORA[idx % 12]} ${Math.floor(idx / 12)}`;

/** Código de verificación: 8 caracteres sin letras que se confunden (0/O, 1/I/L). */
const ALFABETO = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function nuevoCodigo(aleatorio: (n: number) => Buffer = randomBytes): string {
  const b = aleatorio(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALFABETO[b[i] % ALFABETO.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export const codigoValido = (c: unknown): string | null => {
  const s = String(c ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 8 || [...s].some((ch) => !ALFABETO.includes(ch))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
};

export const numeroCertificado = (anio: number, consecutivo: number) => `PS-${anio}-${String(consecutivo).padStart(4, '0')}`;

/** Fecha en Colombia, YYYY-MM-DD (el servidor corre en UTC: de noche ya sería mañana). */
export const fechaISO = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** Vigencia en días (1–90, por defecto 30). */
export function vigenciaDias(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 90 ? n : 30;
}

export function venceEl(expedido: Date, dias: number): string {
  const [y, m, d] = fechaISO(expedido).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + vigenciaDias(dias))).toISOString().slice(0, 10);
}

export type EstadoCertificado = 'vigente' | 'vencido' | 'anulado';
export function estadoCertificado(c: { vence?: string; anulado?: boolean }, hoy: Date): EstadoCertificado {
  if (c.anulado) return 'anulado';
  return String(c.vence || '') >= fechaISO(hoy) ? 'vigente' : 'vencido';
}

/** «Ana María Rojas» → «Ana M. R.» (la verificación pública no muestra nombres completos). */
export function nombreReservado(nombre: unknown): string {
  const partes = String(nombre ?? '').trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return '';
  return [partes[0], ...partes.slice(1).map((p) => `${p.charAt(0).toUpperCase()}.`)].join(' ');
}

const MESES_LARGOS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
/** «2026-12-11» → «11 de diciembre de 2026». */
export function fechaLarga(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return String(iso || '');
  return `${Number(m[3])} de ${MESES_LARGOS[Number(m[2]) - 1]} de ${m[1]}`;
}
