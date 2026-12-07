import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { SuperAdminGuard } from '../activity-audit/integrations/nest/super-admin.guard';
import { SoporteService } from './soporte.service';

/**
 * Soporte desde la app: el administrador del conjunto abre casos, adjunta
 * evidencia y conversa con el equipo de soporte. Nunca ve las notas internas.
 */
@ApiTags('soporte')
@Controller('soporte/casos')
export class SoporteController {
  constructor(private readonly soporte: SoporteService) {}

  @ApiOperation({ summary: 'Casos de soporte del conjunto (sin notas internas)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get()
  listar(@Query('conjunto') conjunto: string, @Req() req: any) {
    return this.soporte.listarAdmin(req, conjunto);
  }

  @ApiOperation({ summary: 'Abrir un caso de soporte' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        tipo: { type: 'string', enum: ['error', 'duda', 'solicitud'] },
        modulo: { type: 'string' },
        desde: { type: 'string', description: 'YYYY-MM-DD' },
        prioridad: { type: 'string', enum: ['normal', 'alta', 'urgente'] },
        asunto: { type: 'string', maxLength: 120 },
        descripcion: { type: 'string', maxLength: 4000 },
        relacionados: { type: 'array', items: { type: 'object' } },
        autorizaAcceso: { type: 'boolean' },
      },
      required: ['asunto', 'descripcion'],
    },
  })
  @Post()
  crear(@Body() body: any, @Req() req: any) {
    return this.soporte.crear(body, req);
  }

  @ApiOperation({ summary: 'Detalle del caso con conversación, evidencia e historial' })
  @Get(':id')
  ver(@Param('id') id: string, @Req() req: any) {
    return this.soporte.verAdmin(id, req);
  }

  @ApiOperation({ summary: 'Adjuntar evidencia (foto o PDF en base64, máx. 8 MB)' })
  @ApiBody({ schema: { type: 'object', properties: { nombre: { type: 'string' }, mimeType: { type: 'string' }, base64: { type: 'string' } }, required: ['base64'] } })
  @Post(':id/evidencia')
  evidencia(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.soporte.agregarEvidencia(id, body, req);
  }

  @ApiOperation({ summary: 'Responder a soporte (reabre el caso si estaba resuelto o esperando)' })
  @ApiBody({ schema: { type: 'object', properties: { texto: { type: 'string' }, adjuntos: { type: 'array', items: { type: 'string' } } }, required: ['texto'] } })
  @Post(':id/mensajes')
  mensaje(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.soporte.mensajeAdmin(id, body, req);
  }

  @ApiOperation({ summary: 'Confirmar la solución y cerrar el caso' })
  @Post(':id/confirmar')
  confirmar(@Param('id') id: string, @Req() req: any) {
    return this.soporte.accionAdmin(id, 'confirmar', req);
  }

  @ApiOperation({ summary: 'Reabrir un caso resuelto (o cerrado hace menos de 5 días)' })
  @Post(':id/reabrir')
  reabrir(@Param('id') id: string, @Req() req: any) {
    return this.soporte.accionAdmin(id, 'reabrir', req);
  }

  @ApiOperation({ summary: 'Marcar como leídos los mensajes de soporte' })
  @Post(':id/leido')
  leido(@Param('id') id: string, @Req() req: any) {
    return this.soporte.marcarLeido(id, req);
  }
}

/** Bandeja del equipo de soporte en la consola. Solo superAdmin. */
@ApiTags('soporte')
@Controller('soporte/consola')
@UseGuards(SuperAdminGuard)
export class SoporteConsolaController {
  constructor(private readonly soporte: SoporteService) {}

  @ApiOperation({ summary: 'Casos de todos los conjuntos' })
  @ApiQuery({ name: 'estado', required: false, description: 'activos | todos | abierto | revision | espera | resuelto | cerrado' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get('casos')
  listar(@Query('estado') estado?: string, @Query('conjunto') conjunto?: string) {
    return this.soporte.listarSoporte({ estado: estado || 'activos', conjunto });
  }

  @ApiOperation({ summary: 'Personas de soporte para asignar casos' })
  @Get('agentes')
  agentes() {
    return this.soporte.agentes();
  }

  @ApiOperation({ summary: 'Detalle completo del caso, con notas internas' })
  @Get('casos/:id')
  ver(@Param('id') id: string, @Req() req: any) {
    return this.soporte.verSoporte(id, req);
  }

  @ApiOperation({ summary: 'Responder al admin o dejar una nota interna' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        texto: { type: 'string' },
        interno: { type: 'boolean', description: 'Nota interna: el admin no la ve ni recibe aviso' },
        accion: { type: 'string', enum: ['pedir_info', 'resolver'] },
        adjuntos: { type: 'array', items: { type: 'string' } },
      },
      required: ['texto'],
    },
  })
  @Post('casos/:id/mensajes')
  mensaje(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.soporte.mensajeSoporte(id, body, req);
  }

  @ApiOperation({ summary: 'Cambiar estado, prioridad o quién atiende' })
  @Put('casos/:id')
  actualizar(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.soporte.actualizarSoporte(id, body, req);
  }

  @ApiOperation({ summary: 'Adjuntar un archivo desde soporte' })
  @Post('casos/:id/evidencia')
  evidencia(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.soporte.agregarEvidencia(id, body, req);
  }

  @ApiOperation({ summary: 'Marcar como leídos los mensajes del admin' })
  @Post('casos/:id/leido')
  leido(@Param('id') id: string, @Req() req: any) {
    return this.soporte.marcarLeido(id, req);
  }
}
