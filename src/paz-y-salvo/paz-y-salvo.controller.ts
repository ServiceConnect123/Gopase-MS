import { Body, Controller, ForbiddenException, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import { FirebaseService } from '../firebase/firebase.service';
import { assertConjuntoPermitido } from '../auth/wsp-access.guard';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import { PazYSalvoService } from './paz-y-salvo.service';

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const rolDe = (req: any) => norm(req?.user?.rol);
const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');

/**
 * Paz y salvo.
 *  - Propietario: el suyo (sin usuario o con el propio).
 *  - Administración (admin del conjunto, superAdmin): cualquier unidad del
 *    conjunto. El contador solo consulta (el guard de solo lectura bloquea POST).
 *  - Inquilino y portería: no.
 *  - Verificación: pública, sin montos ni nombres completos.
 */
@ApiTags('Paz y salvo')
@Controller('paz-y-salvo')
export class PazYSalvoController {
  constructor(
    private readonly pys: PazYSalvoService,
    private readonly firebase: FirebaseService,
  ) {}

  /** Usuario sobre el que se trabaja, validando permisos. */
  private async usuarioObjetivo(req: any, pedido?: string): Promise<string> {
    const yo = String(req?.user?.sub || '');
    const objetivo = String(pedido || '').trim() || yo;
    if (!req?.user) return objetivo;
    const rol = rolDe(req);
    if (rol === 'propietario') {
      if (norm(objetivo) !== norm(yo)) throw new ForbiddenException('Solo puedes pedir tu propio paz y salvo.');
      return yo;
    }
    if (rol === 'inquilino') throw new ForbiddenException('El paz y salvo lo pide el propietario de la unidad.');
    if (!['admin', 'superadmin', 'contador'].includes(rol)) throw new ForbiddenException('No tienes permiso para el paz y salvo.');
    if (!objetivo || norm(objetivo) === norm(yo)) throw new ForbiddenException('Indica la unidad.');
    const perfil = await this.firebase.liveVal<any>(`mirror/usuarios/${safeKey(objetivo)}`).catch(() => null);
    await assertConjuntoPermitido(req, this.firebase, String(perfil?.conjunto ?? perfil?.conjuntoId ?? ''));
    return objetivo;
  }

  @ApiOperation({ summary: '¿La unidad puede recibir paz y salvo? (motivos si no, y el vigente si hay)' })
  @ApiQuery({ name: 'usuario', required: false, description: 'Solo la administración' })
  @Get('estado')
  async estado(@Req() req: any, @Query('usuario') usuario?: string) {
    const objetivo = await this.usuarioObjetivo(req, usuario);
    return { success: true, data: await this.pys.estado(objetivo) };
  }

  @ApiOperation({ summary: 'Expide el paz y salvo (o entrega el vigente) en PDF base64' })
  @Post('expedir')
  async expedir(@Req() req: any, @Body() body: { usuario?: string; solicitadoPara?: string }) {
    const objetivo = await this.usuarioObjetivo(req, body?.usuario);
    if (rolDe(req) === 'contador') throw new ForbiddenException('El contador solo puede consultar.');
    return this.pys.expedir(objetivo, {
      por: String(req?.user?.sub || ''),
      rol: rolDe(req),
      solicitadoPara: body?.solicitadoPara,
    });
  }

  @ApiOperation({ summary: 'Paz y salvo expedidos en el conjunto (administración)' })
  @ApiQuery({ name: 'conjunto', required: false, description: 'Solo superAdmin' })
  @Get('lista')
  async lista(@Req() req: any, @Query('conjunto') conjunto?: string) {
    const rol = rolDe(req);
    let c = String(conjunto || '').trim();
    if (req?.user && rol !== 'superadmin') {
      if (!['admin', 'contador'].includes(rol)) throw new ForbiddenException('Solo la administración.');
      c = String((await conjuntoPropioDelRequest(req, this.firebase)) || '');
    }
    if (!c) throw new ForbiddenException('Indica el conjunto.');
    return { success: true, data: await this.pys.lista(c) };
  }

  @ApiOperation({ summary: 'Anula un paz y salvo (administración del conjunto)' })
  @Post(':codigo/anular')
  async anular(@Req() req: any, @Param('codigo') codigo: string) {
    if (req?.user) {
      const rol = rolDe(req);
      if (rol !== 'admin' && rol !== 'superadmin') throw new ForbiddenException('Solo la administración puede anularlo.');
      await assertConjuntoPermitido(req, this.firebase, await this.pys.conjuntoDe(codigo));
    }
    return this.pys.anular(codigo, String(req?.user?.sub || ''));
  }

  @ApiOperation({ summary: 'Verificación pública de un paz y salvo por su código' })
  @Public()
  @Get('verificar/:codigo')
  async verificar(@Param('codigo') codigo: string) {
    return this.pys.verificar(codigo);
  }
}
