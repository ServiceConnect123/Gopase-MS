/**
 * Recordatorios de mora por WhatsApp: quién recibe hoy, quién no y por qué.
 * Reglas puras (sin Firebase) para poder probarlas.
 *
 * El número del conjunto está vinculado como WhatsApp Web: un envío masivo
 * frecuente o a destiempo arriesga la suspensión del número. Por eso:
 *  1. A cada deudor, máximo un recordatorio cada 7 días.
 *  2. No se le recuerda a quien tiene un pago por confirmar ni a quien está al
 *     día con un acuerdo de pago.
 *  3. Solo se envía de lunes a sábado entre 8 a. m. y 7 p. m. (hora Colombia).
 *  4. Cada día sale máximo el cupo masivo del número; el resto, mañana
 *     (primero quienes deben más meses: la lista ya llega en ese orden).
 */

export const DIAS_ENTRE_RECORDATORIOS = 7;
export const HORARIO = { desde: 8, hasta: 19 };
const DIA_MS = 24 * 60 * 60 * 1000;
const OFFSET_CO_MS = 5 * 60 * 60 * 1000;

export type MotivoOmitido = 'reciente' | 'por_confirmar' | 'acuerdo';

export interface DeudorPlan {
  username: string;
  name: string;
}

export interface Omitido {
  username: string;
  name: string;
  motivo: MotivoOmitido;
  detalle: string;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** Fecha y hora en Colombia (UTC−5) de un instante. */
function enColombia(ahora: number) {
  const d = new Date(ahora - OFFSET_CO_MS);
  return { diaSemana: d.getUTCDay(), hora: d.getUTCHours(), minuto: d.getUTCMinutes() };
}

/** ¿Es lunes a sábado entre 8:00 y 19:00 en Colombia? */
export function enHorario(ahora = Date.now()): boolean {
  const { diaSemana, hora } = enColombia(ahora);
  return diaSemana !== 0 && hora >= HORARIO.desde && hora < HORARIO.hasta;
}

/** Milisegundos hasta la próxima franja permitida (0 si ya está en horario). */
export function msHastaHorario(ahora = Date.now()): number {
  if (enHorario(ahora)) return 0;
  // Avanza a la próxima hora en punto (las franjas empiezan a las 8:00) hasta caer en horario.
  const { minuto } = enColombia(ahora);
  const segundos = new Date(ahora).getUTCSeconds();
  const ms = new Date(ahora).getUTCMilliseconds();
  let t = ahora + (60 - minuto) * 60_000 - segundos * 1000 - ms;
  for (let i = 0; i < 24 * 8 && !enHorario(t); i++) t += 60 * 60_000;
  return Math.max(0, t - ahora);
}

/** Texto corto de la próxima franja: "hoy a las 8:00", "mañana a las 8:00", "el lunes a las 8:00". */
export function textoProximaFranja(ahora = Date.now()): string {
  const espera = msHastaHorario(ahora);
  if (!espera) return 'ahora';
  const destino = ahora + espera;
  const hoy = Math.floor((ahora - OFFSET_CO_MS) / DIA_MS);
  const dia = Math.floor((destino - OFFSET_CO_MS) / DIA_MS);
  const hora = `${enColombia(destino).hora}:00`;
  if (dia === hoy) return `hoy a las ${hora}`;
  if (dia === hoy + 1) return `mañana a las ${hora}`;
  const nombres = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  return `el ${nombres[enColombia(destino).diaSemana]} a las ${hora}`;
}

/**
 * ¿El acuerdo de pago está activo y al día? Al día = ninguna cuota vencida
 * (fecha + días de gracia ya pasaron) que siga sin pagar ni en revisión.
 */
export function acuerdoAlDia(a: any, hoyISO: string): boolean {
  if (!a || norm(a.estado) !== 'activo') return false;
  const gracia = Number(a.diasGracia ?? 5) || 0;
  const hoy = Date.parse(`${String(hoyISO).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(hoy)) return false;
  const cuotas: any[] = Array.isArray(a.cuotas) ? a.cuotas : [];
  return !cuotas.some((c) => {
    const est = norm(c?.estado);
    if (est === 'pagado' || est === 'pagada' || est === 'en_revision') return false;
    const f = Date.parse(`${String(c?.fecha ?? c?.fechaVencimiento ?? '').slice(0, 10)}T00:00:00Z`);
    return Number.isFinite(f) && f + gracia * DIA_MS < hoy;
  });
}

/** Días completos desde un instante (para el texto "hace N días"). */
function diasDesde(t: number, ahora: number): number {
  return Math.max(0, Math.floor((ahora - t) / DIA_MS));
}

/**
 * Reparte los deudores: a quién se le envía hoy, a quién no (y por qué) y
 * quiénes quedan para mañana por el cupo del número.
 */
export function planRecordatorios<T extends DeudorPlan>(
  deudores: T[],
  ctx: {
    /** usuario (minúsculas) → instante del último recordatorio. */
    ultimos: Record<string, number>;
    porConfirmar: Set<string>;
    acuerdoAlDia: Set<string>;
    /** Mensajes masivos que aún puede enviar hoy el número del conjunto. */
    cupo: number;
    ahora?: number;
  },
): { enviar: T[]; omitidos: Omitido[]; manana: T[] } {
  const ahora = ctx.ahora ?? Date.now();
  const enviar: T[] = [];
  const omitidos: Omitido[] = [];
  const manana: T[] = [];
  const cupo = Math.max(0, Math.floor(ctx.cupo));
  for (const d of deudores || []) {
    const u = norm(d.username);
    if (ctx.porConfirmar.has(u)) {
      omitidos.push({ username: d.username, name: d.name, motivo: 'por_confirmar', detalle: 'Tiene un pago por confirmar.' });
      continue;
    }
    if (ctx.acuerdoAlDia.has(u)) {
      omitidos.push({ username: d.username, name: d.name, motivo: 'acuerdo', detalle: 'Está al día con su acuerdo de pago.' });
      continue;
    }
    const ultimo = Number(ctx.ultimos[u]);
    if (Number.isFinite(ultimo) && ahora - ultimo < DIAS_ENTRE_RECORDATORIOS * DIA_MS) {
      const dias = diasDesde(ultimo, ahora);
      omitidos.push({
        username: d.username,
        name: d.name,
        motivo: 'reciente',
        detalle: dias === 0 ? 'Ya recibió un recordatorio hoy.' : `Recibió un recordatorio hace ${dias} ${dias === 1 ? 'día' : 'días'}.`,
      });
      continue;
    }
    if (enviar.length < cupo) enviar.push(d);
    else manana.push(d);
  }
  return { enviar, omitidos, manana };
}
