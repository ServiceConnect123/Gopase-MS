import { Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { BillingService } from './billing.service';
import { EpaycoService } from './epayco.service';
import { AppConfigService } from './app-config.service';
import { Public } from '../auth/public.decorator';
import { SuperAdminGuard } from '../activity-audit/integrations/nest/super-admin.guard';

/** Facturación SaaS: pagos del conjunto hacia el superAdmin (RTDB mirror/facturas). */
@ApiTags('billing')
@Controller('billing')
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly epayco: EpaycoService,
    private readonly appConfig: AppConfigService,
  ) {}

  @ApiOperation({ summary: 'Config de facturación (carpeta de Drive para comprobantes)' })
  @Get('config')
  config() {
    return {
      success: true,
      driveFolderId: this.billing.getDriveFolderId(),
      driveFolderName: this.billing.getDriveFolderName(),
    };
  }

  @ApiOperation({ summary: 'Lista de facturas (opcionalmente por conjunto)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get()
  async list(@Query('conjunto') conjunto?: string) {
    const data = await this.billing.list(conjunto || '');
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Crear factura (la crea el admin; queda pendiente)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        conjunto: { type: 'string' },
        monto: { type: 'number', description: 'monto transferido (pagado) ahora' },
        montoObjetivo: { type: 'number', description: 'monto que debe pagar (precio del plan)' },
        planIdSolicitado: { type: 'string', description: 'si es una solicitud de cambio/activación de plan' },
        ciclo: { type: 'string', enum: ['mensual', 'anual'], description: 'ciclo de la suscripción' },
        moneda: { type: 'string', example: 'COP' },
        periodo: { type: 'string', example: '2026-02' },
        concepto: { type: 'string' },
        comprobanteUrl: { type: 'string', description: 'URL del comprobante (Drive)' },
        creadoPor: { type: 'string' },
        creadoPorNombre: { type: 'string' },
      },
      required: ['conjunto', 'monto'],
    },
  })
  // Los conjuntos pagan su plan solo con ePayco (el pago lo registra
  // EpaycoService). Registrar una factura a mano queda para el superAdmin.
  @UseGuards(SuperAdminGuard)
  @Post()
  async create(@Body() body: any) {
    return this.billing.create(body);
  }

  @ApiOperation({ summary: 'Confirmar/Rechazar/Devolver una factura (superAdmin)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        estado: { type: 'string', enum: ['confirmada', 'rechazada', 'devuelta'] },
        revisadoPor: { type: 'string' },
        nota: { type: 'string', description: 'motivo; en devuelta, el faltante' },
      },
      required: ['estado'],
    },
  })
  @Post(':id/review')
  async review(@Param('id') id: string, @Body() body: any) {
    return this.billing.review(id, body);
  }

  @ApiOperation({ summary: 'Anexar comprobante del pago restante (admin, factura devuelta)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        comprobanteUrl: { type: 'string' },
        montoAdicional: { type: 'number', description: 'monto del pago restante anexado' },
      },
      required: ['comprobanteUrl'],
    },
  })
  // Ya no se anexan comprobantes desde el conjunto (pago solo con ePayco).
  @UseGuards(SuperAdminGuard)
  @Post(':id/comprobante')
  async addComprobante(@Param('id') id: string, @Body() body: any) {
    return this.billing.addComprobante(id, body);
  }

  @ApiOperation({ summary: 'Eliminar factura' })
  @Delete(':id')
  async remove(@Param('id') id: string) {
    return this.billing.remove(id);
  }

  @ApiOperation({ summary: 'Estado de suscripción de un conjunto (alDia/bloqueado/pagadoHasta)' })
  @ApiQuery({ name: 'conjunto', required: true })
  @Get('subscription')
  async subscription(@Query('conjunto') conjunto: string) {
    return this.billing.getEstadoSuscripcion(conjunto || '');
  }

  @ApiOperation({ summary: 'Recalcular bloqueos de todos los conjuntos (manual, para pruebas del cron)' })
  @Post('subscription/recompute')
  async recompute() {
    return this.billing.recomputarBloqueos();
  }

  @ApiOperation({ summary: 'Corrige el pagadoHasta de un conjunto (superAdmin). Útil para ajustar fechas mal calculadas.' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto:    { type: 'string', description: 'Nombre del conjunto.' },
        pagadoHasta: { type: 'string', description: 'Nueva fecha YYYY-MM-DD.' },
      },
      required: ['conjunto', 'pagadoHasta'],
    },
  })
  @UseGuards(SuperAdminGuard)
  @Post('subscription/set-fecha')
  async setFechaSuscripcion(@Body() body: any) {
    return this.billing.setPagadoHasta(String(body?.conjunto || ''), String(body?.pagadoHasta || ''));
  }

  @ApiOperation({ summary: 'Indica si ePayco está completamente configurado (público, para que el admin decida si mostrar el botón de pago electrónico).' })
  @Public()
  @Get('epayco/status')
  async epaycoStatus() {
    const [cfg, medios] = await Promise.all([this.appConfig.getEpaycoConfigForUI(), this.appConfig.getMediosPago()]);
    // Pago electrónico disponible: ePayco configurado y algún medio electrónico habilitado.
    const electronico = medios.tarjeta || medios.pse || medios.nequi;
    return { success: true, configured: cfg.configured && electronico, epaycoConfigurado: cfg.configured, medios };
  }

  // ===========================================================================
  // Datos de pago del superAdmin (Bre-B / cuenta bancaria)
  // ===========================================================================

  @ApiOperation({
    summary: 'Datos de pago del superAdmin (Bre-B o cuenta bancaria). Público — el admin los necesita al pagar.',
  })
  @Public()
  @Get('payment-info')
  async getPaymentInfo() {
    // Forma antigua (tipo/llave/banco… de la cuenta principal) + cuentas activas + medios.
    const data = await this.appConfig.getInfoPagoPublica();
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Guarda los datos de pago del superAdmin (Bre-B o cuenta bancaria). Solo superAdmin.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        tipo:         { type: 'string', enum: ['breb', 'cuenta'] },
        llave:        { type: 'string', description: 'Llave Bre-B (si tipo=breb).' },
        banco:        { type: 'string', description: 'Nombre del banco (si tipo=cuenta).' },
        numeroCuenta: { type: 'string', description: 'Número de cuenta (si tipo=cuenta).' },
        tipoCuenta:   { type: 'string', enum: ['ahorro', 'corriente'] },
        titular:      { type: 'string', description: 'Nombre del titular.' },
      },
      required: ['tipo', 'titular'],
    },
  })
  @UseGuards(SuperAdminGuard)
  @Put('payment-info')
  async savePaymentInfo(@Body() body: any) {
    return this.appConfig.saveDatosPago({
      tipo:         body?.tipo === 'cuenta' ? 'cuenta' : 'breb',
      llave:        String(body?.llave        ?? '').trim(),
      banco:        String(body?.banco        ?? '').trim(),
      numeroCuenta: String(body?.numeroCuenta ?? '').trim(),
      tipoCuenta:   body?.tipoCuenta === 'corriente' ? 'corriente' : 'ahorro',
      titular:      String(body?.titular      ?? '').trim(),
    });
  }

  // ===========================================================================
  // Cobros: cuentas de GoPase y medios de pago habilitados (solo superAdmin)
  // ===========================================================================

  @ApiOperation({ summary: 'Cuentas de GoPase para transferencias y medios habilitados (superAdmin).' })
  @UseGuards(SuperAdminGuard)
  @Get('cobros')
  async getCobros() {
    const [cuentas, medios] = await Promise.all([this.appConfig.getCuentasGopase(), this.appConfig.getMediosPago()]);
    return { success: true, data: { cuentas, medios } };
  }

  @ApiOperation({ summary: 'Agrega una cuenta de GoPase (Bre-B o banco).' })
  @UseGuards(SuperAdminGuard)
  @Post('cuentas')
  async crearCuenta(@Body() body: any) {
    return this.appConfig.guardarCuentaGopase(body || {});
  }

  @ApiOperation({ summary: 'Edita una cuenta de GoPase.' })
  @UseGuards(SuperAdminGuard)
  @Put('cuentas/:id')
  async editarCuenta(@Param('id') id: string, @Body() body: any) {
    return this.appConfig.guardarCuentaGopase(body || {}, id);
  }

  @ApiOperation({ summary: 'Activa/desactiva o marca como principal una cuenta de GoPase.' })
  @UseGuards(SuperAdminGuard)
  @Put('cuentas/:id/estado')
  async estadoCuenta(@Param('id') id: string, @Body() body: any) {
    const patch: { activo?: boolean; principal?: boolean } = {};
    if (typeof body?.activo === 'boolean') patch.activo = body.activo;
    if (body?.principal === true) patch.principal = true;
    return this.appConfig.cambiarCuentaGopase(id, patch);
  }

  @ApiOperation({ summary: 'Elimina una cuenta de GoPase.' })
  @UseGuards(SuperAdminGuard)
  @Delete('cuentas/:id')
  async eliminarCuenta(@Param('id') id: string) {
    return this.appConfig.eliminarCuentaGopase(id);
  }

  @ApiOperation({ summary: 'Medios con los que los conjuntos pueden pagar su plan (tarjeta, PSE, Nequi, transferencia).' })
  @UseGuards(SuperAdminGuard)
  @Put('medios')
  async guardarMedios(@Body() body: any) {
    const dto: Record<string, boolean> = {};
    for (const k of ['tarjeta', 'pse', 'nequi', 'transferencia']) if (typeof body?.[k] === 'boolean') dto[k] = body[k];
    return this.appConfig.saveMediosPago(dto);
  }

  // ===========================================================================
  // ePayco — configuración (solo superAdmin)
  // ===========================================================================

  @ApiOperation({
    summary: 'Estado de la pasarela para la consola (superAdmin): último pago y última notificación de ePayco, conjuntos que la usan. Sin llaves.',
  })
  @UseGuards(SuperAdminGuard)
  @Get('epayco/estado')
  async getEpaycoEstado() {
    return { success: true, data: await this.epayco.estadoPasarela() };
  }

  @ApiOperation({ summary: 'Prueba las llaves de ePayco iniciando sesión en su API (superAdmin). No cobra nada.' })
  @UseGuards(SuperAdminGuard)
  @Post('epayco/probar')
  async probarEpayco() {
    const r = await this.epayco.probarConexion();
    return { success: r.ok, message: r.ok ? 'ePayco respondió bien: las llaves funcionan.' : r.motivo };
  }

  @ApiOperation({
    summary: 'Obtiene la configuración de ePayco (superAdmin). La privateKey se enmascara.',
  })
  @UseGuards(SuperAdminGuard)
  @Get('epayco/config')
  async getEpaycoConfig() {
    const data = await this.appConfig.getEpaycoConfigForUI();
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Guarda la configuración de ePayco en RTDB (superAdmin). Activa desde la UI sin redesplegar.',
    description:
      'Persiste publicKey, privateKey, test y webhookBase en mirror/appConfig/epayco. ' +
      'Si privateKey llega vacía, conserva la guardada (no la borra). ' +
      'Las env vars EPAYCO_* siguen como fallback si el nodo RTDB no existe.',
  })
  @UseGuards(SuperAdminGuard)
  @Put('epayco/config')
  async saveEpaycoConfig(@Body() body: any) {
    const dto = {
      publicKey:   String(body?.publicKey   ?? '').trim(),
      privateKey:  String(body?.privateKey  ?? '').trim(),
      customerId:  String(body?.customerId  ?? '').trim(),
      pKey:        String(body?.pKey        ?? '').trim(),
      test:        body?.test === false || body?.test === 'false' ? false : true,
      webhookBase: String(body?.webhookBase ?? '').trim(),
    };
    return this.appConfig.saveEpaycoConfig(dto);
  }

  // ===========================================================================
  // ePayco — pasarela de pago electrónico (PSE + tarjeta)
  // ===========================================================================

  @ApiOperation({
    summary: 'Crea una sesión de Smart Checkout en ePayco. El frontend usa el sessionId para abrir el modal de pago.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        planId: { type: 'string', example: 'basico' },
        ciclo: { type: 'string', enum: ['mensual', 'anual'] },
        adminEmail: { type: 'string' },
        adminNombre: { type: 'string' },
        adminTelefono: { type: 'string' },
      },
      required: ['conjunto', 'planId', 'ciclo'],
    },
  })
  @Post('epayco/session')
  async epaycoSession(@Body() body: any) {
    const { conjunto, planId, ciclo, adminEmail, adminNombre, adminTelefono } = body || {};
    if (!conjunto || !planId || !ciclo) {
      return { success: false, message: 'conjunto, planId y ciclo son requeridos.' };
    }
    const medios = await this.appConfig.getMediosPago();
    if (!medios.tarjeta && !medios.pse && !medios.nequi) {
      return { success: false, message: 'El pago electrónico no está habilitado. Paga con transferencia y sube el comprobante.' };
    }
    return this.epayco.createSession({ conjunto, planId, ciclo, adminEmail, adminNombre, adminTelefono });
  }

  @ApiOperation({
    summary: 'Confirma un pago de ePayco desde el frontend (tras onResponse). Verifica con la API de ePayco, crea y confirma la factura.',
    description:
      'El frontend llama este endpoint cuando onResponse del checkout reporta éxito. ' +
      'Es el camino principal de registro (no depende del webhook, que puede tardar o no llegar en pruebas). ' +
      'Idempotente: si la factura ya existe con esa referencia, no la duplica.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        refPayco: { type: 'string', description: 'x_ref_payco devuelto por ePayco en onResponse.' },
        conjunto: { type: 'string' },
        planId: { type: 'string' },
        ciclo: { type: 'string', enum: ['mensual', 'anual'] },
        facturaId: { type: 'string', description: 'ID que se pasó en el invoice/extra4 al crear la sesión.' },
        monto: { type: 'number' },
        periodo: { type: 'string', example: '2026-11' },
      },
      required: ['refPayco', 'conjunto', 'planId'],
    },
  })
  @Post('epayco/confirm')
  async epaycoConfirm(@Body() body: any) {
    const { refPayco, conjunto, planId, ciclo, facturaId, monto, periodo } = body || {};
    if (!refPayco || !conjunto || !planId) {
      return { success: false, message: 'refPayco, conjunto y planId son requeridos.' };
    }
    return this.epayco.confirmFromFrontend({ refPayco, conjunto, planId, ciclo, facturaId, monto, periodo });
  }

  @ApiOperation({
    summary: 'Webhook de confirmación de ePayco (respaldo automático). Verifica el pago y extiende la suscripción.',
    description: 'Debe ser público para que ePayco pueda llamarlo. El camino principal es /epayco/confirm (desde el frontend).',
  })
  @Public()
  @Post('epayco/webhook')
  async epaycoWebhook(@Body() body: any) {
    this.billing['logger']?.log?.(`[epayco] webhook recibido: ${JSON.stringify(body || {}).slice(0, 300)}`);
    return this.epayco.handleWebhook(body || {});
  }

  @ApiOperation({
    summary: 'Verifica el estado de una transacción ePayco por su referencia (ref_payco).',
    description:
      'Consulta la API pública de ePayco para confirmar si la transacción fue aceptada. ' +
      'Útil para el frontend después del onResponse del checkout (doble verificación).',
  })
  @Get('epayco/transaction/:ref')
  async epaycoTransaction(@Param('ref') ref: string) {
    if (!ref) return { success: false, message: 'Referencia requerida.' };
    const result = await this.epayco.verifyTransaction(ref);
    return { success: true, ...result };
  }
}
