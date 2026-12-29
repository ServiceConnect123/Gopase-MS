/**
 * Entorno real del servicio (QA vs Prod) y URL pública del frontend.
 *
 * La imagen Docker ya trae APP_ENV (qa | production) desde el CI. Antes el
 * monitoreo, Sentry y los enlaces (registro por QR, invitados, estadías,
 * Mercado Pago) asumían producción si faltaba una variable aparte, así que
 * QA etiquetaba su actividad como 'prod' y enviaba enlaces a producción.
 */

type Env = Record<string, string | undefined>;

export type AppEnv = 'qa' | 'prod' | 'dev';

const FRONTEND_POR_ENTORNO: Record<AppEnv, string> = {
  prod: 'https://gopasehome.site',
  qa: 'https://qa.gopasehome.site',
  dev: 'http://localhost:8081',
};

/** qa | prod | dev a partir de APP_ENV (o NODE_ENV). Por defecto: prod. */
export function appEnv(env: Env = process.env): AppEnv {
  const v = String(env.APP_ENV || env.NODE_ENV || '').trim().toLowerCase();
  if (v === 'qa' || v === 'staging') return 'qa';
  if (v === 'development' || v === 'dev' || v === 'local' || v === 'test') return 'dev';
  return 'prod';
}

/** Etiqueta del monitoreo: AUDIT_ENV explícito o el entorno real. */
export function auditEnv(env: Env = process.env): string {
  return String(env.AUDIT_ENV || appEnv(env)).trim().toLowerCase();
}

/** Entorno de Sentry: SENTRY_ENVIRONMENT explícito o el entorno real. */
export function sentryEnv(env: Env = process.env): string {
  if (env.SENTRY_ENVIRONMENT) return env.SENTRY_ENVIRONMENT;
  const e = appEnv(env);
  return e === 'prod' ? 'production' : e;
}

/** URL pública del frontend, sin "/" final: FRONTEND_URL o la del entorno. */
export function frontendUrl(configurada?: string | null, env: Env = process.env): string {
  const url = String(configurada || env.FRONTEND_URL || '').trim() || FRONTEND_POR_ENTORNO[appEnv(env)];
  return url.replace(/\/+$/, '');
}

/**
 * Qué registros del monitoreo puede borrar este backend (OBS-42).
 *
 * La base de auditoría puede ser compartida entre entornos. Solo el backend de
 * producción borra cualquier entorno; uno de QA o dev solo borra lo etiquetado
 * con su propio entorno, y nada si está etiquetado como 'prod' por error.
 */
export function ambienteBorrableAuditoria(
  solicitado?: string | null,
  env: Env = process.env,
): { permitido: boolean; ambiente?: string } {
  const pedido = String(solicitado || '').trim().toLowerCase() || undefined;
  if (appEnv(env) === 'prod') return { permitido: true, ambiente: pedido };
  const propio = auditEnv(env);
  if (propio === 'prod') return { permitido: false };
  if (pedido && pedido !== propio) return { permitido: false };
  return { permitido: true, ambiente: propio };
}
