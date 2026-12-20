import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { SuperAdminGuard } from '../activity-audit/integrations/nest/super-admin.guard';
import { ConsolaService } from './consola.service';

/** Quién hace la acción (uid del JWT verificado). */
const quien = (req: any) => String(req?.user?.sub || req?.user?.usuario || 'superAdmin');

/**
 * Consola del superadmin. Todas las rutas exigen rol superAdmin en el JWT
 * (SuperAdminGuard: falla cerrado; requiere AUTH_GUARD_ENABLED=true).
 */
@ApiTags('consola')
@Controller('consola')
@UseGuards(SuperAdminGuard)
export class ConsolaController {
  constructor(private readonly consola: ConsolaService) {}

  @ApiOperation({
    summary: 'Resumen de la consola: conjuntos (plan, WhatsApp, admin), WhatsApp global, entregas de hoy, casos y alertas',
  })
  @Get('resumen')
  resumen() {
    return this.consola.resumen();
  }

  @ApiOperation({
    summary: 'WhatsApp: número global, sesiones de conjuntos y entregas de hoy (destinatario enmascarado, máx 100)',
  })
  @Get('whatsapp')
  whatsapp() {
    return this.consola.whatsappDetalle();
  }

  @ApiOperation({
    summary: 'WhatsApp global: estado, desde cuándo, versión, envíos y tope del día, agente y registro de conexión',
  })
  @Get('whatsapp/global')
  whatsappGlobal() {
    return this.consola.whatsappGlobalDetalle();
  }

  @ApiOperation({ summary: 'Casos que el agente pasó a una persona' })
  @ApiQuery({ name: 'estado', required: false, enum: ['abiertos', 'todos'], description: 'Por defecto, abiertos.' })
  @Get('casos')
  casos(@Query('estado') estado?: string) {
    return this.consola.casos(estado === 'todos' ? 'todos' : 'abiertos');
  }

  @ApiOperation({
    summary: 'Responde un caso por el WhatsApp global',
    description: 'Envía el texto al chat, lo agrega al historial del agente como asesor, marca el caso como respondido y mantiene la pausa del agente.',
  })
  @ApiBody({ schema: { type: 'object', properties: { texto: { type: 'string', maxLength: 2000 } }, required: ['texto'] } })
  @Post('casos/:id/responder')
  responder(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.consola.responderCaso(id, body, quien(req));
  }

  @ApiOperation({ summary: 'Devuelve el chat al agente (quita la pausa) y marca el caso como devuelto' })
  @Post('casos/:id/devolver')
  devolver(@Param('id') id: string, @Req() req: any) {
    return this.consola.devolverCaso(id, quien(req));
  }

  @ApiOperation({
    summary: 'Chats del WhatsApp global',
    description: 'Todos los chats privados del número global (los más recientes primero), con quién los atiende: agente, persona, esperando a una persona, agente apagado o sin agente.',
  })
  @Get('chats')
  chats() {
    return this.consola.chats();
  }

  @ApiOperation({ summary: 'Un chat del WhatsApp global con sus mensajes (u = quien escribe, a = agente, h = persona de GoPase, s = automático)' })
  @Get('chats/:id')
  chat(@Param('id') id: string) {
    return this.consola.chat(id);
  }

  @ApiOperation({ summary: 'Responde un chat desde la consola', description: 'Pausa el agente en ese chat y marca sus casos abiertos como respondidos.' })
  @ApiBody({ schema: { type: 'object', properties: { texto: { type: 'string', maxLength: 2000 } }, required: ['texto'] } })
  @Post('chats/:id/responder')
  responderChat(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.consola.responderChat(id, body, quien(req));
  }

  @ApiOperation({ summary: 'Toma el chat: el agente deja de responder ahí por 24 h' })
  @Post('chats/:id/tomar')
  tomarChat(@Param('id') id: string) {
    return this.consola.tomarChat(id);
  }

  @ApiOperation({ summary: 'Devuelve el chat al agente (quita la pausa y cierra los casos abiertos)' })
  @Post('chats/:id/devolver')
  devolverChat(@Param('id') id: string, @Req() req: any) {
    return this.consola.devolverChat(id, quien(req));
  }

  @ApiOperation({
    summary: 'Registra que el superadmin entra como administrador a un conjunto',
    description: 'Queda en la auditoría del conjunto y en RTDB consola/ingresos. Con el ajuste pedirMotivo, el motivo es obligatorio.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { conjunto: { type: 'string' }, motivo: { type: 'string', maxLength: 300 } },
      required: ['conjunto'],
    },
  })
  @Post('ingresos')
  ingresar(@Body() body: any, @Req() req: any) {
    return this.consola.registrarIngreso(body, quien(req), {
      ip: String(req?.ip || '') || undefined,
      userAgent: String(req?.headers?.['user-agent'] || '') || undefined,
    });
  }

  @ApiOperation({ summary: 'Registra la salida del modo administrador' })
  @Post('ingresos/:id/salir')
  salir(@Param('id') id: string, @Req() req: any) {
    return this.consola.salirIngreso(id, quien(req));
  }

  @ApiOperation({ summary: 'Últimos 20 ingresos como administrador (opcionalmente de un conjunto)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get('ingresos')
  ingresos(@Query('conjunto') conjunto?: string) {
    return this.consola.ingresos(conjunto);
  }

  @ApiOperation({ summary: 'Ajustes de la consola (alertas y modo administrador)' })
  @Get('ajustes')
  ajustes() {
    return this.consola.ajustes();
  }

  @ApiOperation({
    summary: 'Guarda los ajustes de la consola (parcial)',
    description:
      'alertaSinMensajesH 0–168, alertaCaidasHora 0–60, expiraModoAdminMin 5–1440 (enteros); pedirMotivo y avisarAdmin booleanos.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        alertaSinMensajesH: { type: 'integer', minimum: 0, maximum: 168 },
        alertaCaidasHora: { type: 'integer', minimum: 0, maximum: 60 },
        pedirMotivo: { type: 'boolean' },
        avisarAdmin: { type: 'boolean' },
        expiraModoAdminMin: { type: 'integer', minimum: 5, maximum: 1440 },
      },
    },
  })
  @Put('ajustes')
  guardarAjustes(@Body() body: any) {
    return this.consola.guardarAjustes(body);
  }
}
