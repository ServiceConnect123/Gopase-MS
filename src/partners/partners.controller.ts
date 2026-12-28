import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SuperAdminGuard } from '../activity-audit/integrations/nest/super-admin.guard';
import { Public } from '../auth/public.decorator';
import { SoloPartnerGuard } from './partner-scope.guard';
import { PartnersCoreService } from './partners-core.service';
import { PartnersService } from './partners.service';

const uid = (req: any) => String(req?.user?.sub || '');

/** Administración de partners (solo superAdmin). */
@ApiTags('partners')
@UseGuards(SuperAdminGuard)
@Controller('partners')
export class PartnersController {
  constructor(private readonly partners: PartnersService, private readonly core: PartnersCoreService) {}

  @ApiOperation({ summary: 'Partners con sus ventas y comisiones del mes (YYYY-MM)' })
  @Get()
  listar(@Query('mes') mes?: string) { return this.partners.listar(mes); }

  @ApiOperation({ summary: 'Crea un partner y su acceso. Devuelve la clave temporal una sola vez.' })
  @Post()
  crear(@Body() body: any) { return this.partners.crear(body || {}); }

  @ApiOperation({ summary: 'Conjuntos sin partner, para asignar' })
  @Get('conjuntos-libres')
  libres() { return this.partners.conjuntosLibres(); }

  @ApiOperation({ summary: 'Prospectos de todos los partners' })
  @Get('prospectos')
  prospectos() { return this.partners.prospectos(); }

  @ApiOperation({ summary: 'Decide si un prospecto es otro conjunto o el mismo que ya estaba' })
  @Post('prospectos/:id/revision')
  revision(@Param('id') id: string, @Body() body: any) { return this.partners.resolverProspecto(id, body?.distinto === true); }

  @ApiOperation({ summary: 'Aprueba o rechaza que el partner gane por un conjunto que administra' })
  @Post('conjuntos/:conjuntoId/conflicto')
  conflicto(@Param('conjuntoId') id: string, @Body() body: any) { return this.partners.resolverConflicto(id, body?.aprobar === true); }

  @ApiOperation({ summary: 'Liquidaciones de un mes' })
  @Get('liquidaciones/:mes')
  liquidaciones(@Param('mes') mes: string) { return this.partners.liquidaciones(mes); }

  @ApiOperation({ summary: 'Marca como pagada la liquidación de un partner (la transferencia se hace por fuera)' })
  @Post('liquidaciones/:mes/:id/pagar')
  pagar(@Param('mes') mes: string, @Param('id') id: string, @Body() body: any, @Req() req: any) {
    return this.partners.pagar(id, mes, body || {}, uid(req));
  }

  @ApiOperation({ summary: 'Descuenta la comisión de lo que se le devolvió al conjunto' })
  @Post('comisiones/:id/devolucion')
  devolucion(@Param('id') id: string, @Body() body: any) { return this.core.devolver(id, body?.monto); }

  @ApiOperation({ summary: 'Material del kit, usos del mes y pedidos de los partners' })
  @Get('kit')
  kit() { return this.partners.kit(false); }

  @Post('kit')
  crearMaterial(@Body() body: any) { return this.partners.guardarMaterial(body || {}); }

  @Post('kit/pedidos/:id/resolver')
  resolverPedido(@Param('id') id: string) { return this.partners.resolverPedido(id); }

  @Put('kit/:id')
  editarMaterial(@Param('id') id: string, @Body() body: any) { return this.partners.guardarMaterial(body || {}, id); }

  @Delete('kit/:id')
  borrarMaterial(@Param('id') id: string) { return this.partners.borrarMaterial(id); }

  @ApiOperation({ summary: 'Ficha del partner' })
  @Get(':id')
  ver(@Param('id') id: string) { return this.partners.ver(id); }

  @ApiOperation({ summary: 'Cambia el acuerdo, el estado o los datos del partner' })
  @Put(':id')
  editar(@Param('id') id: string, @Body() body: any) { return this.partners.editar(id, body || {}); }

  @ApiOperation({ summary: 'Genera una clave temporal nueva para enviarla a mano' })
  @Post(':id/acceso')
  acceso(@Param('id') id: string) { return this.partners.nuevoAcceso(id); }

  @Post(':id/conjuntos')
  asignar(@Param('id') id: string, @Body() body: any) { return this.partners.asignar(id, String(body?.conjuntoId || '')); }

  @Delete(':id/conjuntos/:conjuntoId')
  quitar(@Param('id') id: string, @Param('conjuntoId') conjuntoId: string) { return this.partners.quitar(id, conjuntoId); }
}

/** Lo que usa el partner. El id sale siempre del token, nunca del request. */
@ApiTags('partner')
@UseGuards(SoloPartnerGuard)
@Controller('partner')
export class PartnerController {
  constructor(private readonly partners: PartnersService) {}

  @ApiOperation({ summary: 'Todo lo del partner: conjuntos, prospectos, comisiones por mes y en espera' })
  @Get('resumen')
  resumen(@Req() req: any) { return this.partners.resumen(uid(req)); }

  @ApiOperation({ summary: 'Reserva un conjunto por 60 días' })
  @Post('prospectos')
  prospecto(@Req() req: any, @Body() body: any) { return this.partners.registrarProspecto(uid(req), body || {}); }

  @ApiOperation({ summary: 'Guarda a dónde se le paga' })
  @Put('pago')
  pago(@Req() req: any, @Body() body: any) { return this.partners.guardarPago(uid(req), body || {}); }

  @ApiOperation({ summary: 'Sube la cuenta de cobro o factura de un mes cerrado' })
  @Post('liquidaciones/:mes/soporte')
  soporte(@Req() req: any, @Param('mes') mes: string, @Body() body: any) { return this.partners.subirSoporte(uid(req), mes, body?.url); }

  @Get('kit')
  kit() { return this.partners.kit(true); }

  @Post('kit/pedidos')
  pedir(@Req() req: any, @Body() body: any) { return this.partners.pedirMaterial(uid(req), body?.texto); }

  @Post('kit/:id/uso')
  uso(@Param('id') id: string) { return this.partners.registrarUso(id); }
}

/** Página del enlace de venta (sin sesión). */
@Public()
@ApiTags('partner-publico')
@Controller('partner-publico')
export class PartnerPublicoController {
  constructor(private readonly partners: PartnersService) {}

  @ApiOperation({ summary: 'Nombre y contacto del partner de un enlace de venta' })
  @Get(':codigo')
  ver(@Param('codigo') codigo: string) { return this.partners.publico(codigo); }
}
