import { Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Post, Put, Query, Req } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { assertConjuntoPermitido } from '../auth/wsp-access.guard';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AgreementsService } from './agreements.service';

/**
 * CRUD de acuerdos contra Firebase (RTDB). Reemplaza Sheets.
 */
@ApiTags('agreements')
@Controller('agreements')
export class AgreementsController {
  constructor(
    private readonly agreements: AgreementsService,
    private readonly firebase: FirebaseService,
  ) {}

  @ApiOperation({ summary: 'Acuerdo en PDF (el propietario el suyo; la administración los de su conjunto)' })
  @Get(':id/pdf')
  async pdf(@Req() req: any, @Param('id') id: string) {
    const a = await this.agreements.getById(id);
    if (!a) throw new NotFoundException('El acuerdo no existe.');
    if (req?.user) {
      const rol = String(req.user.rol || '').toLowerCase();
      const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
      if (rol === 'propietario' || rol === 'inquilino') {
        if (norm(a.usuario) !== norm(req.user.sub)) throw new ForbiddenException('Este acuerdo no es tuyo.');
      } else if (['admin', 'superadmin', 'contador'].includes(rol)) {
        await assertConjuntoPermitido(req, this.firebase, String(a.conjunto || ''));
      } else {
        throw new ForbiddenException('No tienes permiso para ver este acuerdo.');
      }
    }
    return this.agreements.pdf(id);
  }

  @ApiOperation({ summary: 'Lista de acuerdos (filtrada por conjunto y/o usuario)' })
  @ApiQuery({ name: 'usuario', required: false })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get()
  async list(@Query('usuario') usuario?: string, @Query('conjunto') conjunto?: string) {
    const data = await this.agreements.list({ usuario: usuario || '', conjunto: conjunto || '' });
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Crear acuerdo (devuelve suscripciones push de afectados)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        usuario: { type: 'string' },
        tipo: { type: 'string' },
        descripcion: { type: 'string' },
        monto: { type: 'string' },
        fechaInicio: { type: 'string' },
        fechaFin: { type: 'string' },
        estado: { type: 'string' },
        aplicaA: { type: 'string', description: "'todos' o username" },
        createdBy: { type: 'string' },
        createdAt: { type: 'string' },
      },
      required: ['descripcion', 'fechaFin'],
    },
  })
  @Post()
  async create(@Body() body: any) {
    return this.agreements.create(body);
  }

  @ApiOperation({ summary: 'Editar acuerdo' })
  @Put(':id')
  async update(@Param('id') id: string, @Body() body: any) {
    return this.agreements.update(id, body);
  }

  @ApiOperation({ summary: 'Eliminar acuerdo' })
  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.agreements.remove(id);
  }
}
