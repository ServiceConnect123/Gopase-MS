import { Body, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { FirebaseService } from '../firebase/firebase.service';
import { Public } from '../auth/public.decorator';
import { assertConjuntoPermitido, esSuperAdmin } from '../auth/wsp-access.guard';
import { esAdmin } from '../auth/user-admin.rules';
import { assertPuedeVerCuenta } from '../payments/payments-access';
import { PasarelasService } from './pasarelas.service';

/**
 * Pasarela de pagos de cada conjunto. Solo el administrador del conjunto (o el
 * superAdmin) conecta, prueba o desconecta. Los residentes solo ven si hay pago
 * en línea y crean sus cobros.
 */
@ApiTags('pasarelas')
@Controller('pasarelas')
export class PasarelasController {
  constructor(
    private readonly pasarelas: PasarelasService,
    private readonly firebase: FirebaseService,
  ) {}

  /** Solo administración del conjunto. Sin req.user (guard JWT apagado) no restringe. */
  private async soloAdmin(req: any, conjunto: string) {
    if (!String(conjunto || '').trim()) throw new ForbiddenException('Indica el conjunto.');
    if (!req?.user || esSuperAdmin(req)) return;
    if (!esAdmin(req.user.rol)) throw new ForbiddenException('Solo la administración puede configurar los pagos en línea.');
    await assertConjuntoPermitido(req, this.firebase, conjunto);
  }

  private quien(req: any, body?: any): string {
    return String(req?.user?.sub || body?.usuario || 'admin');
  }

  @ApiOperation({ summary: 'Estado de la pasarela del conjunto (administrador). Nunca devuelve llaves privadas.' })
  @Get('conjunto')
  async estado(@Req() req: any, @Query('conjunto') conjunto: string) {
    await this.soloAdmin(req, conjunto);
    return this.pasarelas.estadoAdmin(conjunto);
  }

  @ApiOperation({ summary: 'Prueba llaves (las enviadas o las guardadas) sin guardarlas ni cobrar.' })
  @Post('conjunto/probar')
  async probar(@Req() req: any, @Body() body: any) {
    await this.soloAdmin(req, body?.conjunto);
    return this.pasarelas.probar(body.conjunto, body);
  }

  @ApiOperation({ summary: 'Conecta la pasarela del conjunto: valida, prueba y guarda las llaves cifradas.' })
  @Put('conjunto')
  async conectar(@Req() req: any, @Body() body: any) {
    await this.soloAdmin(req, body?.conjunto);
    return this.pasarelas.conectar(body.conjunto, body, this.quien(req, body));
  }

  @ApiOperation({ summary: 'Desconecta la pasarela y borra las llaves.' })
  @Delete('conjunto')
  async desconectar(@Req() req: any, @Query('conjunto') conjunto: string) {
    await this.soloAdmin(req, conjunto);
    return this.pasarelas.desconectar(conjunto, this.quien(req));
  }

  @ApiOperation({ summary: 'URL de Mercado Pago para que el administrador autorice a Gopase (OAuth).' })
  @Get('mercadopago/conectar')
  async conectarMercadoPago(@Req() req: any, @Query('conjunto') conjunto: string) {
    await this.soloAdmin(req, conjunto);
    return this.pasarelas.urlConectarMercadoPago(conjunto, this.quien(req));
  }

  @ApiOperation({ summary: 'Vuelta desde Mercado Pago tras autorizar. Público: el navegador llega aquí desde Mercado Pago.' })
  @Public()
  @Get('mercadopago/oauth/callback')
  async callbackMercadoPago(@Query('code') code: string, @Query('state') state: string, @Res() res: any) {
    const destino = await this.pasarelas.callbackMercadoPago(String(code || ''), String(state || ''));
    return res.redirect(302, destino);
  }

  @ApiOperation({ summary: 'Si los residentes del conjunto pueden pagar en línea.' })
  @Get('publico')
  async publico(@Req() req: any, @Query('conjunto') conjunto: string) {
    if (req?.user && !esSuperAdmin(req)) await assertConjuntoPermitido(req, this.firebase, conjunto);
    return this.pasarelas.estadoPublico(conjunto);
  }

  @ApiOperation({ summary: 'Crea el cobro en la pasarela del conjunto para los meses elegidos.' })
  @Post('pago/sesion')
  async sesion(@Req() req: any, @Body() body: any) {
    const usuario = String(body?.usuario || '').trim();
    await assertPuedeVerCuenta(req, this.firebase, usuario);
    const rol = String(req?.user?.rol || '').toLowerCase();
    const pagadoPor = rol === 'inquilino'
      ? { usuario: String(req.user.sub || ''), nombre: String(body?.nombre || ''), rol: 'inquilino' }
      : null;
    return this.pasarelas.crearSesion({
      usuario,
      periodos: Array.isArray(body?.periodos) ? body.periodos : [],
      extras: Array.isArray(body?.extras) ? body.extras : [],
      pagadoPor,
      email: body?.email,
      nombre: body?.nombre,
      telefono: body?.telefono,
    });
  }

  @ApiOperation({ summary: 'Confirma un cobro con la referencia que devolvió el checkout (verifica con ePayco).' })
  @Post('pago/confirmar')
  async confirmar(@Req() req: any, @Body() body: any) {
    const invoice = String(body?.invoice || '').trim();
    const cobro = await this.pasarelas.cobro(invoice);
    if (!cobro) return { success: false, message: 'No encontramos ese cobro.' };
    await assertPuedeVerCuenta(req, this.firebase, cobro.usuario);
    return this.pasarelas.confirmar(invoice, String(body?.refPayco || ''));
  }

  @ApiOperation({ summary: 'El propietario cerró el checkout sin pagar: libera los meses del cobro.' })
  @Post('pago/cancelar')
  async cancelar(@Req() req: any, @Body() body: any) {
    const invoice = String(body?.invoice || '').trim();
    const cobro = await this.pasarelas.cobro(invoice);
    if (!cobro) return { success: false, message: 'No encontramos ese cobro.' };
    await assertPuedeVerCuenta(req, this.firebase, cobro.usuario);
    return this.pasarelas.cancelar(invoice);
  }

  @ApiOperation({ summary: 'Evento de Wompi (respaldo). Público; exige el checksum del secreto de eventos del conjunto.' })
  @Public()
  @HttpCode(200)
  @Post('wompi/eventos/:conjuntoKey')
  async eventoWompi(@Param('conjuntoKey') conjuntoKey: string, @Body() body: any, @Headers('x-event-checksum') checksum?: string) {
    return this.pasarelas.eventoWompi(conjuntoKey, body || {}, checksum);
  }

  @ApiOperation({ summary: 'Aviso de Mercado Pago (respaldo). Público; el pago se consulta con el permiso del conjunto.' })
  @Public()
  @HttpCode(200)
  @Post('mercadopago/webhook/:conjuntoKey')
  async avisoMercadoPago(@Param('conjuntoKey') conjuntoKey: string, @Body() body: any, @Query() q: any) {
    const tipo = String(body?.type || body?.topic || q?.type || q?.topic || '');
    const id = String(body?.data?.id || q?.['data.id'] || q?.id || '');
    return this.pasarelas.avisoMercadoPago(conjuntoKey, tipo, id);
  }

  @ApiOperation({ summary: 'Aviso de ePayco (respaldo). Público: lo llama ePayco; exige la firma del conjunto.' })
  @Public()
  @Post('epayco/webhook/:conjuntoKey')
  async webhook(@Param('conjuntoKey') conjuntoKey: string, @Body() body: any) {
    return this.pasarelas.webhook(conjuntoKey, body || {});
  }
}
