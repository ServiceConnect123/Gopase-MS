import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from './public.decorator';

/**
 * Solo lectura para conjuntos SUSPENDIDOS por falta de pago.
 *
 * Cuando el conjunto no pagó su suscripción, su administrador SÍ puede entrar y
 * ver todo, pero no crear/editar/eliminar nada. Este guard (global, después del
 * JwtAuthGuard) rechaza con 403 cualquier escritura (POST/PUT/PATCH/DELETE) de
 * un usuario cuyo token tiene `suspendido: true`.
 *
 * Se permiten igualmente:
 *   - Lecturas (GET) y preflight (OPTIONS).
 *   - Rutas @Public() (login, ops): no llevan usuario suspendido.
 *   - Pagar la suscripción (/billing*) y leer el perfil propio (/auth*, /profile),
 *     para que el admin pueda regularizar y seguir operando su cuenta.
 *   - Casos de soporte (/soporte*): pedir ayuda no cambia datos del conjunto.
 *   - superAdmin: nunca se le aplica (no pertenece a un conjunto).
 *
 * Rol CONTADOR: siempre en solo lectura (ve Finanzas, Reportes, Pagos, Gastos
 * y Acuerdos para su trabajo, pero no confirma, registra ni edita nada). Solo
 * escribe en su sesión/perfil, anuncios, soporte y la consulta al asistente de
 * Finanzas (POST que no cambia datos).
 *
 * Como el flag viaja firmado en el JWT, no hay consulta extra por request. Un
 * token emitido ANTES de la suspensión no trae el flag; el corte efectivo de
 * ese usuario ocurre en su siguiente login (o al expirar el token).
 */
@Injectable()
export class ReadOnlyGuard implements CanActivate {
  // Prefijos que un conjunto suspendido SÍ puede escribir (pagar y gestionar su cuenta;
  // /anuncios solo registra que vio un anuncio, la gestión es del superAdmin;
  // /soporte: el admin suspendido también necesita pedir ayuda).
  private static readonly ESCRITURA_PERMITIDA = ['/billing', '/auth', '/profile', '/anuncios', '/soporte'];

  // Contador: lo mismo, menos /billing (no paga la suscripción) y más el
  // asistente de Finanzas, que es un POST de solo consulta.
  private static readonly ESCRITURA_CONTADOR = ['/auth', '/profile', '/anuncios', '/soporte'];
  private static readonly RUTAS_CONTADOR = ['/payments/finance-chat'];

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const method = String(req?.method || 'GET').toUpperCase();
    const esEscritura = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    if (!esEscritura) return true;

    const user = req?.user;
    const path = String(req?.route?.path ?? req?.originalUrl ?? req?.url ?? '').split('?')[0];
    const seg = '/' + (path.split('/').filter(Boolean)[0] || '');

    if (String(user?.rol || '').trim().toLowerCase() === 'contador') {
      if (ReadOnlyGuard.ESCRITURA_CONTADOR.includes(seg)) return true;
      if (ReadOnlyGuard.RUTAS_CONTADOR.some((r) => path === r || path.startsWith(r + '/'))) return true;
      throw new ForbiddenException('El rol contador es de solo consulta: no puede crear, editar ni eliminar.');
    }

    // Sin usuario (guard JWT desactivado) o token sin el flag: no restringe.
    if (!user || user.suspendido !== true) return true;
    // El superAdmin no pertenece a un conjunto; nunca se le aplica.
    if (String(user.rol || '').toLowerCase() === 'superadmin') return true;

    if (ReadOnlyGuard.ESCRITURA_PERMITIDA.includes(seg)) return true;

    throw new ForbiddenException(
      'El conjunto está suspendido por falta de pago. El acceso es solo de lectura hasta regularizar la suscripción.',
    );
  }
}
