import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { rutaPermitidaPartner } from './partners.rules';

/**
 * El partner vende GoPase, no trabaja en ningún conjunto: su sesión solo sirve
 * para /partner y su propia cuenta. Sin esto, al no tener conjunto, los demás
 * guards lo dejarían consultar residentes, pagos o cartera de cualquiera.
 */
@Injectable()
export class PartnerScopeGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()])) return true;
    const req = context.switchToHttp().getRequest();
    if (String(req?.user?.rol ?? '').trim().toLowerCase() !== 'partner') return true;
    if (rutaPermitidaPartner(req?.method, req?.originalUrl ?? req?.url ?? '')) return true;
    throw new ForbiddenException('Tu cuenta de partner no tiene acceso a la información de los conjuntos.');
  }
}

/** Rutas del partner: exige el rol en el token (falla cerrado). */
@Injectable()
export class SoloPartnerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const rol = String(context.switchToHttp().getRequest()?.user?.rol ?? '').trim().toLowerCase();
    if (rol !== 'partner') throw new ForbiddenException('Esta sección es solo para partners.');
    return true;
  }
}
