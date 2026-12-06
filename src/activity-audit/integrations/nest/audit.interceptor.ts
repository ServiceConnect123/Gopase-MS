// ==========================================
// activity-audit · integración NestJS · interceptor
// ==========================================

import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { ActivityLogger } from '../../core/activity-logger';
import { ACTIVITY_LOGGER } from './activity-audit.tokens';
import { modoAdminDe } from '../../core/modo-admin';

/** Campos que NUNCA deben quedar registrados en los logs de auditoría. */
const SENSITIVE_KEYS = [
  'password',
  'passwordenc',
  'passwordplain',
  'newpassword',
  'token',
  'registrotoken',
  'authorization',
  'privatekey',
  'serviceaccountjson',
];

/**
 * Interceptor global: audita cada request HTTP de forma no bloqueante.
 * No añade latencia (el log es fire-and-forget) y nunca lanza.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(@Inject(ACTIVITY_LOGGER) private readonly activity: ActivityLogger) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();

    const req = ctx.switchToHttp().getRequest();
    const method = String(req?.method || 'GET').toUpperCase();
    const path = String(req?.route?.path ?? req?.originalUrl ?? req?.url ?? '');

    // Etiqueta la petición (usuario/conjunto/rol) para que cualquier error
    // posterior —incluso en lecturas GET— llegue a Sentry con quién lo sufrió.
    if (!path.startsWith('/audit')) {
      const who = resolveWho(req);
      this.activity.bindRequest({
        usuario: who.usuario !== 'anonimo' ? who.usuario : undefined,
        conjunto: who.conjunto,
        rol: req?.user?.rol || req?.user?.role || undefined,
      });
    }

    // Solo se auditan ESCRITURAS significativas (crear/editar/eliminar). Las
    // lecturas (GET) no se registran para no inundar el log. Tampoco se audita
    // el propio módulo de auditoría (evita auto-registro en bucle).
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (!isWrite || path.startsWith('/audit')) return next.handle();

    // Rutas que el FRONTEND ya audita con un log enriquecido (usuario legible,
    // mes, conjunto y captura de evidencia). Se omiten aquí para no duplicar el
    // registro. El /drive/upload también se ignora (es parte de la captura).
    if (isSelfAudited(path)) return next.handle();

    const start = Date.now();
    return next.handle().pipe(
      tap({
        next: () => this.emit(req, method, path, start, 200),
        error: (e) => {
          const status = e?.status ?? e?.getStatus?.() ?? 500;
          // Se reporta CUALQUIER error (5xx = error, 4xx = warning en Sentry) y su
          // id queda en el log para cruzar monitoreo y Sentry.
          this.emit(req, method, path, start, status, e);
        },
      }),
    );
  }

  private emit(
    req: any,
    method: string,
    path: string,
    start: number,
    statusCode: number,
    error?: unknown,
  ): void {
    try {
      const { accion, recurso } = describe(method, path);
      // Vista legible para el monitoreo, p. ej. "Eliminó Pago" / "Creó Propietario".
      const vista = `${accion} ${recurso}`;
      const { usuario, conjunto } = resolveWho(req);
      // Superadmin en modo administrador: se registra con su nombre (ver modo-admin.ts).
      const modoAdmin = modoAdminDe(req);

      this.activity.log({
        vista,
        usuario,
        conjunto,
        error,
        forzar: !!modoAdmin,
        detalle: {
          ...(modoAdmin ? { modoAdmin: { ingresoId: modoAdmin } } : {}),
          accion,
          recurso,
          metodo: method,
          endpoint: path,
          id: req?.params?.id ?? req?.params?.usuario ?? undefined,
          params: req?.params ?? {},
          body: redact(req?.body),
        },
        evidenciaUrl: req?.body?.evidenciaUrl,
        meta: {
          ip: req?.ip,
          userAgent: req?.headers?.['user-agent'],
          durationMs: Date.now() - start,
          statusCode,
        },
      });
    } catch {
      /* el interceptor nunca debe romper el request */
    }
  }
}

/** Quién hace la petición: usuario y conjunto (del JWT o, si no, del body/query). */
function resolveWho(req: any): { usuario: string; conjunto?: string } {
  const usuario =
    req?.user?.uid || req?.user?.username || req?.body?.usuario || req?.body?.username || 'anonimo';
  const conjunto = req?.user?.conjunto || req?.body?.conjunto || req?.query?.conjunto || undefined;
  return { usuario: String(usuario), conjunto: conjunto ? String(conjunto) : undefined };
}

/**
 * Rutas auditadas por el frontend con evidencia (captura) para evitar un log
 * duplicado del interceptor. Hoy: pagos (crear/editar/eliminar/revisar) y la
 * subida de la propia captura a Drive.
 */
function isSelfAudited(path: string): boolean {
  const seg = path.split('/').filter(Boolean)[0] || '';
  // onboarding: el servicio registra su propio evento (con el usuario y conjunto
  // reales) y su cuerpo lleva la contraseña y el token del alta.
  return seg === 'payments' || seg === 'drive' || seg === 'onboarding';
}

/** Verbo de acción legible según el método HTTP. */
function accionDeMetodo(method: string): string {
  switch (method) {
    case 'POST': return 'Creó';
    case 'PUT':
    case 'PATCH': return 'Editó';
    case 'DELETE': return 'Eliminó';
    default: return 'Acción';
  }
}

/** Nombre de recurso legible a partir del primer segmento de la ruta. */
const RESOURCE_LABELS: Record<string, string> = {
  payments: 'Pago',
  users: 'Usuario',
  properties: 'Conjunto',
  zones: 'Zona común',
  reservations: 'Reserva',
  roles: 'Rol',
  reports: 'Reporte',
  events: 'Evento',
  agreements: 'Acuerdo',
  guests: 'Invitado',
  profile: 'Perfil',
  drive: 'Archivo',
  notifications: 'Notificación',
  auth: 'Autenticación',
};

function recursoDeRuta(path: string): string {
  const seg = path.split('/').filter(Boolean)[0] || '';
  return RESOURCE_LABELS[seg] || (seg ? seg.charAt(0).toUpperCase() + seg.slice(1) : 'Recurso');
}

/**
 * Sub-rutas POST que NO son "crear un registro" sino acciones/consultas con
 * una etiqueta propia más clara. La clave es el último segmento de la ruta.
 */
const ACTION_OVERRIDES: Record<string, { accion: string; recurso: string }> = {
  import: { accion: 'Importó', recurso: 'por carga masiva' },
  review: { accion: 'Revisó', recurso: 'Pago' },
  'duplicates/validate': { accion: 'Validó', recurso: 'Pago duplicado' },
  preference: { accion: 'Generó', recurso: 'link de pago' },
  'analyze-receipt': { accion: 'Analizó', recurso: 'comprobante' },
  'finance-chat': { accion: 'Consultó', recurso: 'IA financiera' },
};

function describe(method: string, path: string): { accion: string; recurso: string } {
  const segs = path.split('/').filter(Boolean);
  // Detecta sub-rutas de acción (p. ej. payments/review, payments/import).
  const sub1 = segs.slice(1).join('/'); // todo tras el recurso
  const subLast = segs[segs.length - 1] || '';
  const override = ACTION_OVERRIDES[sub1] || ACTION_OVERRIDES[subLast];
  if (method === 'POST' && override) return override;

  return { accion: accionDeMetodo(method), recurso: recursoDeRuta(path) };
}

/** Enmascara credenciales/tokens en el body antes de auditarlo. */
function redact(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object') return {};
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const key of Object.keys(out)) {
    if (SENSITIVE_KEYS.includes(key.toLowerCase())) out[key] = '[REDACTED]';
  }
  return out;
}
