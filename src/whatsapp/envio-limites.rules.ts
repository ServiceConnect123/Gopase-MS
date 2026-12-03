/**
 * Límites de envío por número de WhatsApp (reglas puras, sin Firebase).
 *
 * Los números se vinculan como WhatsApp Web (cliente no oficial). WhatsApp no
 * publica un número "seguro" de mensajes: detecta el envío masivo por patrón y
 * por reportes. Estos topes NO garantizan que no haya bloqueos; reducen el
 * volumen y el ritmo para bajar el riesgo:
 *
 * - Tope diario por número (día en hora de Colombia), con un sub-tope menor para
 *   los envíos MASIVOS (canales 'soloGopase' y 'soloConjunto').
 * - Calentamiento: después de una caída por cierre de sesión de WhatsApp (o de
 *   la fecha que se configure a mano), los topes arrancan al 20% y suben por
 *   semanas.
 * - Pausa mínima entre mensajes masivos con variación aleatoria.
 */
import { CanalWsp, CLAVE_GOPASE } from './remitente.rules';

export interface Limites {
  /** Mensajes por día de este número (todos los tipos). */
  topeDia: number;
  /** De esos, cuántos pueden ser de envíos masivos. */
  topeMasivoDia: number;
}

export interface ContadorDia {
  total: number;
  masivo: number;
}

/** Valores por defecto: conservadores para el número global de GoPase. */
export const LIMITES_BASE = {
  gopase: { topeDia: 60, topeMasivoDia: 25 },
  conjunto: { topeDia: 250, topeMasivoDia: 150 },
};

const DIA_MS = 24 * 60 * 60 * 1000;

export function esMasivo(canal: CanalWsp): boolean {
  return canal === 'soloGopase' || canal === 'soloConjunto';
}

/** Día (YYYY-MM-DD) en hora de Colombia (UTC−5, sin horario de verano). */
export function diaColombia(ahora = Date.now()): string {
  return new Date(ahora - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Factor de calentamiento según los días desde la última caída/vinculación:
 * semana 1 → 20%, semana 2 → 40%, semana 3 → 70%, después → 100%.
 */
export function factorCalentamiento(desdeMs: number | null | undefined, ahora = Date.now()): number {
  if (!desdeMs || !Number.isFinite(desdeMs)) return 1;
  if (desdeMs > ahora) return 0.2;
  const dias = (ahora - desdeMs) / DIA_MS;
  if (dias < 7) return 0.2;
  if (dias < 14) return 0.4;
  if (dias < 21) return 0.7;
  return 1;
}

/** Límites de un número (clave de sesión) con el calentamiento aplicado. */
export function limitesDeSesion(
  clave: string,
  opts: { base?: Partial<typeof LIMITES_BASE>; calentarDesde?: number | null; ahora?: number } = {},
): Limites {
  const base = { ...LIMITES_BASE, ...(opts.base || {}) };
  const b = clave === CLAVE_GOPASE ? base.gopase : base.conjunto;
  const f = factorCalentamiento(opts.calentarDesde, opts.ahora);
  const topeDia = Math.max(1, Math.floor(b.topeDia * f));
  const topeMasivoDia = Math.max(1, Math.min(topeDia, Math.floor(b.topeMasivoDia * f)));
  return { topeDia, topeMasivoDia };
}

/** ¿Puede salir un mensaje más hoy? Devuelve el motivo si no. */
export function puedeEnviarHoy(c: ContadorDia, l: Limites, masivo: boolean): { ok: true } | { ok: false; motivo: string } {
  if ((c?.total || 0) >= l.topeDia) {
    return { ok: false, motivo: `Se alcanzó el tope diario de este número de WhatsApp (${l.topeDia} mensajes). Continúa mañana.` };
  }
  if (masivo && (c?.masivo || 0) >= l.topeMasivoDia) {
    return { ok: false, motivo: `Se alcanzó el tope diario de envíos masivos de este número (${l.topeMasivoDia}). Continúa mañana.` };
  }
  return { ok: true };
}

/** Pausa entre mensajes masivos: mínimo `minMs`, más hasta un 100% aleatorio. */
export function pausaMasiva(minMs: number, azar = Math.random()): number {
  const base = Math.max(1000, Number(minMs) || 0);
  return base + Math.floor(base * Math.min(1, Math.max(0, azar)));
}

/** Lee un número positivo de una variable de entorno; si no sirve, el defecto. */
export function numeroEnv(v: unknown, defecto: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : defecto;
}
