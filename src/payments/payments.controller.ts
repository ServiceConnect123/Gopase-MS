import { filtrarListaPagos } from './lista-filtros.rules';
import { PLANTILLAS_MORA } from './recordatorio-mora.rules';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { assertConjuntoPermitido, esSuperAdmin, WspAccessGuard, WspRoles } from '../auth/wsp-access.guard';
import { validarDestino } from './mover-mes.rules';
import { esPersonal } from '../auth/user-admin.rules';
import { generateReceiptPng } from '../notifications/receipt-image.generator';
import { hoyISO, PagadoPor, pagadoPorInquilino, puedePagarPorCuenta } from '../tenants/tenant-rules';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { excelAportesRecaudo, excelBalancesRecaudos } from './recaudos-export';
import { pdfAportesRecaudo } from './pdf/aportes-pdf';
import { pdfEstadoPagos } from './pdf/estado-pagos-pdf';
import { pdfInformeMes } from './pdf/informe-mes-pdf';
import { PaymentsImportService } from './payments-import.service';
import {
  alcanceDePagos,
  assertPuedeAdministrarPago,
  assertPuedeVerCuenta,
} from './payments-access';

/**
 * Lecturas de la pantalla de Pagos (data ya calculada). El frontend solo pinta.
 * Lee de Firebase RTDB (mirror/). No usa Sheets.
 */
@ApiTags('payments')
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly paymentsImport: PaymentsImportService,
    private readonly firebase: FirebaseService,
  ) {}

  /**
   * Inquilino: solo puede actuar sobre la cuenta de SU propietario y solo si
   * este le delegó el pago de la administración y el arriendo está vigente.
   */
  private async assertInquilinoPagaPor(req: any, cuenta: string): Promise<PagadoPor> {
    const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
    const yo = usuarios[String(req.user?.sub || '').replace(/[.#$/\[\]]/g, '_')];
    if (!puedePagarPorCuenta(yo, cuenta)) {
      throw new ForbiddenException('El propietario no te ha delegado el pago de la administración.');
    }
    return pagadoPorInquilino(yo, cuenta) as PagadoPor;
  }

  /**
   * "Pagado por" de un pago: el inquilino en sesión, o el inquilino que indica
   * el admin al registrar un pago que hizo ese inquilino (debe ser inquilino de
   * la cuenta). Cualquier otro caso: sin "pagado por".
   */
  /**
   * Quién hace la acción (para «registró» y «confirmó» en el detalle del pago,
   * HU-R2.7): usuario del token, su nombre y su rol. Sin token (procesos
   * internos) no se marca nada.
   */
  private async actorDe(req: any): Promise<{ usuario: string; nombre: string; rol: string } | undefined> {
    const usuario = String(req?.user?.sub || '').trim();
    if (!usuario) return undefined;
    let nombre = '';
    try {
      const u = await this.firebase.liveVal<any>(`mirror/usuarios/${usuario.replace(/[.#$/\[\]]/g, '_')}`);
      nombre = String(u?.nombre || u?.name || '');
    } catch {
      /* sin perfil: queda solo el usuario */
    }
    return { usuario, nombre, rol: String(req?.user?.rol || '') };
  }

  private async pagadoPorDe(req: any, cuenta: string, indicado?: unknown): Promise<PagadoPor | null> {
    const rol = String(req?.user?.rol || '').toLowerCase();
    if (rol === 'inquilino') return this.assertInquilinoPagaPor(req, cuenta);
    const quien = String((indicado as any)?.usuario ?? indicado ?? '').trim();
    if (!quien || (rol !== 'admin' && rol !== 'superadmin')) return null;
    const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
    const p = pagadoPorInquilino(usuarios[quien.replace(/[.#$/\[\]]/g, '_')], cuenta);
    if (!p) throw new BadRequestException('Ese inquilino no pertenece a la unidad del pago.');
    return p;
  }

  /**
   * Recibo de pago (PNG en base64) de uno o varios pagos del mismo propietario.
   * Es el MISMO recibo que se envía por WhatsApp. Se arma en el servidor con los
   * datos reales de RTDB. Lo puede pedir el propietario (sus pagos), el admin
   * (pagos de su conjunto) o el superAdmin.
   */
  @ApiOperation({ summary: 'Meses que un propietario puede pagar (hasta dic. del año siguiente)' })
  @ApiQuery({ name: 'usuario', required: true })
  @ApiQuery({ name: 'fondo', required: false, description: 'Tipo de recaudo (por defecto Administración)' })
  @Get('payable-months')
  @UseGuards(WspAccessGuard)
  @WspRoles('admin', 'superadmin', 'propietario', 'inquilino')
  async payableMonths(@Req() req: any, @Query('usuario') usuario?: string, @Query('fondo') fondo?: string) {
    const u = String(usuario || '').trim();
    if (!u) throw new BadRequestException('Falta el usuario.');
    if (!esSuperAdmin(req)) {
      if (String(req.user?.rol || '').toLowerCase() === 'propietario') {
        if (String(req.user?.sub || '').toLowerCase() !== u.toLowerCase()) {
          throw new ForbiddenException('Solo puedes consultar tus propios meses.');
        }
      } else if (String(req.user?.rol || '').toLowerCase() === 'inquilino') {
        await this.assertInquilinoPagaPor(req, u);
      } else {
        const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
        const conj = String(usuarios[u.replace(/[.#$/\[\]]/g, '_')]?.conjunto || '');
        await assertConjuntoPermitido(req, this.firebase, conj);
      }
    }
    return { success: true, data: await this.payments.getPayableMonths(u, fondo || undefined) };
  }

  @ApiOperation({ summary: 'Recibo de pago (PNG base64) por ids de pago' })
  @ApiQuery({ name: 'ids', required: true, description: 'Ids separados por coma' })
  @Get('receipt')
  @UseGuards(WspAccessGuard)
  @WspRoles('admin', 'superadmin', 'propietario', 'inquilino')
  async receipt(@Req() req: any, @Query('ids') ids?: string) {
    const lista = String(ids || '').split(',').map((x) => x.trim()).filter(Boolean);
    const r = await this.payments.buildReceiptData(lista);
    if (!r.ok) throw new BadRequestException(r.message);
    if (!esSuperAdmin(req)) {
      const rol = String(req.user?.rol || '').toLowerCase();
      if (rol === 'propietario') {
        if (String(req.user?.sub || '').toLowerCase() !== r.usuario.toLowerCase()) {
          throw new ForbiddenException('Solo puedes ver tus propios recibos.');
        }
      } else if (rol === 'inquilino') {
        await this.assertInquilinoPagaPor(req, r.usuario);
      } else {
        await assertConjuntoPermitido(req, this.firebase, r.conjunto);
      }
    }
    const png = await generateReceiptPng(r.data);
    return { success: true, numeroRecibo: r.data.numeroRecibo, png: png.toString('base64') };
  }

  // ==========================================================================
  // Carga masiva de PAGOS (Excel, una hoja por propietario)
  // ==========================================================================

  @ApiOperation({
    summary: 'Descargar plantilla Excel de pagos (una hoja por propietario)',
    description:
      'mode=edit: cada hoja trae TODOS los pagos del propietario (todos los años). ' +
      'mode=create: hojas con una fila de ejemplo. Edición directa, sin OCR ni Mercado Pago.',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @ApiQuery({ name: 'mode', required: false, enum: ['create', 'edit'] })
  @Get('import-template')
  async importTemplate(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('superAdmin') superAdmin?: string,
    @Query('mode') mode?: 'create' | 'edit',
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    const buffer = await this.paymentsImport.generateTemplate({
      conjunto: alcance.conjunto,
      isSuperAdmin: alcance.isSuperAdmin,
      mode: mode === 'create' ? 'create' : 'edit',
    });
    return {
      success: true,
      fileName: `gopase_pagos.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buffer.toString('base64'),
    };
  }

  @ApiOperation({
    summary: 'Importar pagos desde Excel (crear/actualizar/eliminar en bloque)',
    description:
      'dryRun=true devuelve el resumen sin aplicar (preview). dryRun=false aplica si no hay errores. ' +
      'Edición directa sobre los pagos; no pasa por Mercado Pago ni OCR.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        superAdmin: { type: 'boolean' },
        fileBase64: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
      required: ['fileBase64'],
    },
  })
  @Post('import')
  async importFile(
    @Req() req: any,
    @Body()
    body: { conjunto?: string; superAdmin?: boolean; fileBase64: string; dryRun?: boolean },
  ) {
    const alcance = await alcanceDePagos(
      req,
      this.firebase,
      { conjunto: body?.conjunto, superAdmin: body?.superAdmin },
      { soloPersonal: true },
    );
    const summary = await this.paymentsImport.processImport({
      conjunto: alcance.conjunto,
      isSuperAdmin: alcance.isSuperAdmin,
      fileBase64: body.fileBase64 || '',
      dryRun: body.dryRun !== false, // por defecto dry-run (seguro)
    });
    return { success: summary.errores === 0, summary };
  }

  @ApiOperation({ summary: 'Lista de propietarios con estado de pago (vista admin)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @Get('admin-list')
  async adminList(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('year') year?: string,
    @Query('superAdmin') superAdmin?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { sinResidentes: true });
    const data = await this.payments.getAdminList(
      alcance.conjunto,
      year ? parseInt(year, 10) : new Date().getFullYear(),
      alcance.isSuperAdmin,
    );
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Estado de pago mes a mes de un usuario' })
  @ApiQuery({ name: 'username', required: true })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @Get('user-months')
  async userMonths(@Req() req: any, @Query('username') username: string, @Query('year') year?: string) {
    await assertPuedeVerCuenta(req, this.firebase, username);
    const data = await this.payments.getUserMonths(
      username || '',
      year ? parseInt(year, 10) : new Date().getFullYear(),
    );
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Pagos crudos del conjunto en el año (vista admin, lista de pagos)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @ApiQuery({ name: 'estado', required: false, description: "'por_confirmar': solo pendientes y en proceso (lo que usa el Inicio)" })
  @Get('list')
  async list(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('year') year?: string,
    @Query('superAdmin') superAdmin?: string,
    @Query('estado') estado?: string,
    @Query('recientesDias') recientesDias?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { sinResidentes: true });
    const data = await this.payments.getPaymentsList(
      alcance.conjunto,
      year ? parseInt(year, 10) : new Date().getFullYear(),
      alcance.isSuperAdmin,
    );
    // El Inicio solo cuenta los por confirmar y la campana solo usa los recientes:
    // no hace falta mandar todos los pagos de todos los años.
    if (estado || recientesDias) {
      return { success: true, data: filtrarListaPagos(data as any[], { estado: String(estado || ''), recientesDias: Number(recientesDias) }) };
    }
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Pagos de un propietario (su propia vista)' })
  @ApiQuery({ name: 'username', required: true })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @Get('owner')
  async owner(@Req() req: any, @Query('username') username: string, @Query('year') year?: string) {
    await assertPuedeVerCuenta(req, this.firebase, username);
    const data = await this.payments.getOwnerPayments(
      username || '',
      year ? parseInt(year, 10) : new Date().getFullYear(),
    );
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Estadística de pago de un propietario en el año (mes a mes + totales)' })
  @ApiQuery({ name: 'username', required: true })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @Get('owner-stats')
  async ownerStats(@Req() req: any, @Query('username') username: string, @Query('year') year?: string) {
    await assertPuedeVerCuenta(req, this.firebase, username);
    const data = await this.payments.getOwnerStats(
      username || '',
      year ? parseInt(year, 10) : new Date().getFullYear(),
    );
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Desglose de lo pagado por un propietario por tipo de recaudo (fondo)' })
  @ApiQuery({ name: 'username', required: true })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @Get('owner-fund-breakdown')
  async ownerFundBreakdown(@Req() req: any, @Query('username') username: string, @Query('year') year?: string) {
    await assertPuedeVerCuenta(req, this.firebase, username);
    const data = await this.payments.getOwnerFundBreakdown(
      username || '',
      year ? parseInt(year, 10) : new Date().getFullYear(),
    );
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Informe del mes (ingresos y gastos) en PDF',
    description: 'Recibe las líneas del mes tal como las muestra Finanzas (para que las cifras coincidan con la pantalla) y devuelve el PDF en base64. Solo la administración.',
  })
  @Post('informe-mes-pdf')
  async informeMesPdf(
    @Req() req: any,
    @Body() body: { conjunto?: string; periodo?: string; ingresos?: any[]; ingresosExtra?: any[]; gastos?: any[] },
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto: body?.conjunto }, { soloPersonal: true });
    const periodo = String(body?.periodo || '').trim().slice(0, 40);
    if (!periodo) throw new BadRequestException('Indica el mes del informe.');
    const lista = (v: unknown) => (Array.isArray(v) ? v.slice(0, 5000) : []);
    const txt = (v: unknown, max = 200) => String(v ?? '').slice(0, max);
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const pdf = pdfInformeMes({
      conjunto: alcance.conjunto || 'GoPase',
      periodo,
      generadoEl: hoyISO(),
      ingresos: lista(body?.ingresos).map((i: any) => ({ nombre: txt(i?.nombre, 120), concepto: txt(i?.concepto, 120), fondo: txt(i?.fondo, 80), valor: num(i?.valor) })),
      ingresosExtra: lista(body?.ingresosExtra).map((i: any) => ({ descripcion: txt(i?.descripcion), fecha: txt(i?.fecha, 10), monto: num(i?.monto) })),
      gastos: lista(body?.gastos).map((g: any) => ({ descripcion: txt(g?.descripcion, 400), fecha: txt(g?.fecha, 10), monto: num(g?.monto), categoria: txt(g?.categoria, 60) })),
    });
    const slug = (v: string) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return {
      success: true,
      fileName: `informe_${slug(periodo)}_${slug(alcance.conjunto || 'conjunto')}.pdf`,
      mimeType: 'application/pdf',
      base64: pdf.toString('base64'),
    };
  }

  @ApiOperation({
    summary: 'Reporte "Estado de pagos" en PDF (resumen con gráficos + listado por gravedad)',
    description: 'Mismos datos que al-dia-report. Solo la administración. Devuelve el PDF en base64.',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @Get('al-dia-report-pdf')
  async alDiaReportPdf(@Req() req: any, @Query('conjunto') conjunto?: string, @Query('superAdmin') superAdmin?: string) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    const data = await this.payments.getAlDiaReport(alcance.conjunto, alcance.isSuperAdmin);
    const pdf = pdfEstadoPagos({ ...data, conjunto: data.conjunto || 'GoPase' });
    const slug = String(data.conjunto || 'conjunto').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return {
      success: true,
      fileName: `estado_pagos_${slug}_${data.generadoEl}.pdf`,
      mimeType: 'application/pdf',
      base64: pdf.toString('base64'),
    };
  }

  @ApiOperation({
    summary: 'Reporte "al día" de todos los propietarios (meses M-2, M-1 y actual + regla de gracia 10 días)',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @Get('al-dia-report')
  async alDiaReport(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('superAdmin') superAdmin?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    const data = await this.payments.getAlDiaReport(alcance.conjunto, alcance.isSuperAdmin);
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Deudores con meses vencidos en mora, cada uno con sus meses, su total y el mensaje de recordatorio armado',
    description: 'Solo la administración del conjunto. 1 mes / 2 meses / 3 o más (ofrece acuerdo de pago).',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get('debtors-mora')
  async debtorsMora(@Req() req: any, @Query('conjunto') conjunto?: string) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto }, { soloPersonal: true });
    // La lista muestra a TODOS los deudores; quien no tiene celular sale con
    // sinWhatsapp (antes desaparecía y la cifra no cuadraba con Pagos).
    const data = await this.payments.getDeudoresMora(alcance.conjunto, { onlyWithPhone: false });
    return { success: true, data, plantillas: PLANTILLAS_MORA };
  }

  @ApiOperation({ summary: 'Deudores de un mes (con teléfono) para recordatorios' })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'month', required: true })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'onlyWithPhone', required: false, type: Boolean })
  @Get('debtors')
  async debtors(
    @Req() req: any,
    @Query('month') month: string,
    @Query('conjunto') conjunto?: string,
    @Query('year') year?: string,
    @Query('onlyWithPhone') onlyWithPhone?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto }, { soloPersonal: true });
    const data = await this.payments.getDebtors(
      alcance.conjunto,
      month || '',
      year ? parseInt(year, 10) : new Date().getFullYear(),
      onlyWithPhone !== 'false',
    );
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Resumen financiero del año (desglose mensual + totales + saldo de caja con arrastre)',
    description: 'Calcula en backend lo que kpi.tsx hacía en cliente. El saldo de caja arrastra el saldo acumulado de años anteriores.',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @Get('finance-summary')
  async financeSummary(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('year') year?: string,
    @Query('superAdmin') superAdmin?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, {});
    const data = await this.payments.getFinanceSummary(
      alcance.conjunto,
      year ? parseInt(year, 10) : new Date().getFullYear(),
      alcance.isSuperAdmin,
    );
    // Los movimientos traen pagos de otras unidades: solo para la administración.
    const personal = !req?.user || esSuperAdmin(req) || esPersonal(req.user.rol);
    return { success: true, ...data, movimientos: personal ? data.movimientos : [] };
  }

  @ApiOperation({
    summary: 'Excel con los balances de los tipos de recaudo distintos al de administración',
    description: 'Hojas: Balances (saldo por tipo de recaudo), Movimientos (cajas propias) y Traslados. Solo la administración.',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @Get('recaudos-balances-export')
  async recaudosBalancesExport(@Req() req: any, @Query('conjunto') conjunto?: string, @Query('year') year?: string) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto }, { soloPersonal: true });
    const anio = year ? parseInt(year, 10) : new Date().getFullYear();
    const resumen = await this.payments.getFinanceSummary(alcance.conjunto, anio, alcance.isSuperAdmin);
    const buffer = await excelBalancesRecaudos(resumen, { conjunto: alcance.conjunto || 'GoPase', year: anio });
    const slug = String(alcance.conjunto || 'conjunto').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_');
    return {
      success: true,
      fileName: `balances_recaudos_${slug}_${anio}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buffer.toString('base64'),
    };
  }

  /** Traslados y préstamos entre cajas: solo la administración del conjunto (o superAdmin). */
  private async assertAdminDeConjunto(req: any, conjunto: string): Promise<void> {
    if (!req?.user) return;
    const rol = String(req.user.rol || '').toLowerCase();
    if (rol !== 'admin' && rol !== 'superadmin') {
      throw new ForbiddenException('Solo la administración puede mover dinero entre cajas.');
    }
    await assertConjuntoPermitido(req, this.firebase, conjunto);
  }

  @ApiOperation({
    summary: 'Trasladar dinero entre cajas (o prestar)',
    description:
      'Movimiento interno: no es ingreso ni gasto. Valida saldo del origen, cajas distintas y, ' +
      'si el origen es de uso restringido, que traiga soporte (acta). Se guarda como reporte tipo "Traslado".',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        desde: { type: 'string', description: 'Fondo de origen ("Administración" = caja general)' },
        hacia: { type: 'string', description: 'Fondo de destino' },
        monto: { type: 'number' },
        motivo: { type: 'string' },
        fecha: { type: 'string', description: 'YYYY-MM-DD (por defecto hoy)' },
        soporte: { type: 'string', description: 'URL del acta' },
        prestamo: { type: 'boolean' },
        fechaDevolucion: { type: 'string', description: 'YYYY-MM-DD, obligatorio si es préstamo' },
        entreCuentas: { type: 'boolean', description: 'true si el dinero se movió entre cuentas bancarias' },
      },
      required: ['conjunto', 'desde', 'hacia', 'monto', 'motivo'],
    },
  })
  @Post('traslado')
  async traslado(@Req() req: any, @Body() body: any) {
    const conjunto = String(body?.conjunto || '').trim();
    await this.assertAdminDeConjunto(req, conjunto);
    return this.payments.createTraslado({
      ...body,
      conjunto,
      usuario: String(req?.user?.sub || body?.usuario || ''),
    });
  }

  @ApiOperation({ summary: 'Devolver un préstamo entre cajas (crea el traslado de reverso)' })
  @ApiBody({ schema: { type: 'object', properties: { conjunto: { type: 'string' } }, required: ['conjunto'] } })
  @Post('traslado/:id/devolver')
  async devolverPrestamo(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    const conjunto = String(body?.conjunto || '').trim();
    await this.assertAdminDeConjunto(req, conjunto);
    return this.payments.devolverPrestamo(conjunto, id, String(req?.user?.sub || body?.usuario || ''));
  }

  @ApiOperation({
    summary: 'Marca/desmarca un pago como duplicado validado (no vuelve al reporte)',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { id: { type: 'string' }, ok: { type: 'boolean' } },
      required: ['id'],
    },
  })
  @Post('duplicates/validate')
  async validateDuplicate(@Req() req: any, @Body() body: { id: string; ok?: boolean }) {
    await assertPuedeAdministrarPago(req, this.firebase, body?.id);
    return this.payments.setDuplicateOk(body.id, body.ok !== false);
  }

  @ApiOperation({ summary: 'Pagos duplicados por (usuario+mes+año) para auditar' })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number, description: 'year<=0 = todos los años' })
  @ApiQuery({ name: 'superAdmin', required: false, type: Boolean })
  @Get('duplicates')
  async duplicates(
    @Req() req: any,
    @Query('conjunto') conjunto?: string,
    @Query('year') year?: string,
    @Query('superAdmin') superAdmin?: string,
  ) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    const data = await this.payments.getDuplicatePayments(
      alcance.conjunto,
      year !== undefined ? parseInt(year, 10) : new Date().getFullYear(),
      alcance.isSuperAdmin,
    );
    return { success: true, data };
  }

  // ==================== ESCRITURAS (Fase 2) ====================

  @ApiOperation({ summary: 'Crear pago(s) de administración (uno por mes)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        usuario: { type: 'string' },
        montoPerMonth: { type: 'string' },
        meses: { type: 'array', items: { type: 'string' } },
        year: { type: 'number' },
        estado: { type: 'string', example: 'Confirmado' },
        referencia: { type: 'string' },
        conjunto: { type: 'string' },
        conjuntoId: { type: 'string' },
      },
      required: ['usuario', 'montoPerMonth', 'meses', 'year', 'estado'],
    },
  })
  @Post()
  async create(
    @Req() req: any,
    @Body()
    body: {
      usuario: string;
      montoPerMonth: string | number;
      meses?: string[];
      year: number;
      estado: string;
      referencia?: string;
      conjunto?: string;
      conjuntoId?: string;
      concepto?: string;
      tipoRecaudo?: string;
      periodos?: Array<{ mes: string; anio: number }>;
    },
  ) {
    // Inquilino: solo registra pagos de la unidad de su propietario si este
    // se lo delegó. Siempre quedan Pendientes (el admin los confirma).
    const pagadoPor = await this.pagadoPorDe(req, body?.usuario, (body as any)?.pagadoPor);
    // La cuenta destino debe ser propia (propietario), delegada (inquilino) o
    // del conjunto del personal. Solo la administración registra pagos ya
    // confirmados: lo que envía un residente queda Pendiente de revisión.
    await assertPuedeVerCuenta(req, this.firebase, body?.usuario);
    if (req?.user && !esSuperAdmin(req) && !esPersonal(req.user.rol)) {
      body = { ...body, estado: 'Pendiente' };
    }
    return this.payments.createPayments({
      pagadoPor,
      periodos: Array.isArray(body.periodos) ? body.periodos : undefined,
      usuario: body.usuario,
      montoPerMonth: body.montoPerMonth,
      meses: body.meses || [],
      year: body.year || new Date().getFullYear(),
      estado: body.estado,
      referencia: body.referencia || '',
      conjunto: body.conjunto,
      conjuntoId: body.conjuntoId,
      concepto: body.concepto,
      tipoRecaudo: body.tipoRecaudo,
      registradoPor: await this.actorDe(req),
    });
  }

  @ApiOperation({ summary: 'Pago con varias líneas: meses de administración + cuotas de cobros extra + aportes (un solo comprobante)' })
  @Post('compuesto')
  async createCompuesto(@Req() req: any, @Body() body: any) {
    const pagadoPor = await this.pagadoPorDe(req, body?.usuario, body?.pagadoPor);
    await assertPuedeVerCuenta(req, this.firebase, body?.usuario);
    const personal = !req?.user || esSuperAdmin(req) || esPersonal(req.user.rol);
    return this.payments.crearPagoCompuesto({
      usuario: String(body?.usuario || ''),
      estado: personal ? String(body?.estado || 'Pendiente') : 'Pendiente',
      referencia: String(body?.referencia || ''),
      conjunto: body?.conjunto,
      conjuntoId: body?.conjuntoId,
      pagadoPor,
      esPersonal: personal,
      admin: body?.admin && Array.isArray(body.admin.periodos) && body.admin.periodos.length ? body.admin : null,
      extras: Array.isArray(body?.extras) ? body.extras : [],
      registradoPor: await this.actorDe(req),
    });
  }

  @ApiOperation({ summary: 'Cobros extra de una unidad: cuotas de los obligatorios y aportes voluntarios abiertos' })
  @Get('cobros-extra')
  async cobrosExtra(@Req() req: any, @Query('usuario') usuario?: string) {
    const u = String(usuario || '').trim();
    if (!u) throw new BadRequestException('Falta el usuario.');
    await assertPuedeVerCuenta(req, this.firebase, u);
    const personal = !req?.user || esSuperAdmin(req) || esPersonal(req.user.rol);
    const data = await this.payments.getCobrosExtra(u, { incluirOcultos: personal });
    return { success: true, data };
  }

  @ApiOperation({
    summary: 'Excel de un tipo de recaudo: cuánto ha aportado cada propietario y sus pagos',
    description: 'Se descarga desde "Ver detalle" del recaudo. Solo la administración.',
  })
  @ApiQuery({ name: 'conjunto', required: false })
  @ApiQuery({ name: 'fondo', required: true })
  @ApiQuery({ name: 'formato', required: false, enum: ['xlsx', 'pdf'] })
  @ApiQuery({ name: 'mes', required: false, description: 'AAAA-MM: solo los aportes de ese mes' })
  @Get('recaudo-aportes-export')
  async recaudoAportesExport(
    @Req() req: any,
    @Query('fondo') fondo: string,
    @Query('conjunto') conjunto?: string,
    @Query('superAdmin') superAdmin?: string,
    @Query('formato') formato?: string,
    @Query('mes') mes?: string,
  ) {
    if (!String(fondo || '').trim()) throw new BadRequestException('Indica el tipo de recaudo.');
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    if (mes && !/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) throw new BadRequestException('El mes debe tener el formato AAAA-MM.');
    const data = await this.payments.aportesDeRecaudo(alcance.conjunto, fondo, alcance.isSuperAdmin, mes);
    if (!data) throw new NotFoundException('No existe ese tipo de recaudo en el conjunto.');
    const slug = (v: string) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (String(formato || '').toLowerCase() === 'pdf') {
      const pdf = pdfAportesRecaudo({ ...data, conjunto: alcance.conjunto || 'GoPase' });
      return {
        success: true,
        fileName: `aportes_${slug(data.fondo)}${data.mes ? `_${data.mes}` : ''}_${slug(alcance.conjunto || 'conjunto')}.pdf`,
        mimeType: 'application/pdf',
        base64: pdf.toString('base64'),
      };
    }
    const buffer = await excelAportesRecaudo(data, { conjunto: alcance.conjunto || 'GoPase' });
    return {
      success: true,
      fileName: `aportes_${slug(data.fondo)}${data.mes ? `_${data.mes}` : ''}_${slug(alcance.conjunto || 'conjunto')}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buffer.toString('base64'),
    };
  }

  @ApiOperation({ summary: 'Admin: resumen por tipo de recaudo (avance, matriz por cuotas, deudores de cobros extra)' })
  @Get('recaudos-resumen')
  async recaudosResumen(@Req() req: any, @Query('conjunto') conjunto?: string, @Query('superAdmin') superAdmin?: string) {
    const alcance = await alcanceDePagos(req, this.firebase, { conjunto, superAdmin }, { soloPersonal: true });
    const data = await this.payments.getRecaudosResumen(alcance.conjunto, alcance.isSuperAdmin);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Editar un pago existente' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        usuario: { type: 'string' },
        concepto: { type: 'string' },
        valor: { type: 'string' },
        fecha: { type: 'string' },
        estado: { type: 'string' },
        referencia: { type: 'string' },
      },
    },
  })
  @Put(':id')
  async update(@Req() req: any, @Param('id') id: string, @Body() body: Record<string, any>) {
    await assertPuedeAdministrarPago(req, this.firebase, id);
    // Si cambia el titular, el nuevo también debe ser del conjunto del admin.
    if (body?.usuario !== undefined) await assertPuedeVerCuenta(req, this.firebase, String(body.usuario));
    return this.payments.updatePayment(id, body);
  }

  @ApiOperation({ summary: 'Mover un pago a otro mes (corrige el mes del concepto y deja historial)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { mes: { type: 'number', description: '0 = enero … 11 = diciembre' }, anio: { type: 'number' } },
      required: ['mes', 'anio'],
    },
  })
  @Post(':id/mover')
  async mover(@Req() req: any, @Param('id') id: string, @Body() body: { mes: number; anio: number }) {
    await assertPuedeAdministrarPago(req, this.firebase, id);
    const v = validarDestino(body);
    if (!v.ok) return { success: false, message: (v as { message: string }).message };
    const por = {
      usuario: String(req?.user?.username || req?.user?.usuario || req?.user?.uid || req?.user?.sub || ''),
      rol: String(req?.user?.rol || req?.user?.role || ''),
    };
    return this.payments.moverPagoMes(id, v.mes, v.anio, por);
  }

  @ApiOperation({ summary: 'Eliminar un pago' })
  @Delete(':id')
  async remove(@Req() req: any, @Param('id') id: string) {
    await assertPuedeAdministrarPago(req, this.firebase, id);
    return this.payments.deletePayment(id);
  }

  @ApiOperation({ summary: 'Aprobar/Rechazar un pago (actualiza reserva vinculada)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        estado: { type: 'string', enum: ['Confirmado', 'Rechazado'] },
        valor: { type: 'string' },
        referencia: { type: 'string' },
      },
      required: ['id', 'estado'],
    },
  })
  @Post('review')
  async review(
    @Req() req: any,
    @Body() body: {
      id: string; estado: 'Confirmado' | 'Rechazado'; valor?: string | number; referencia?: string;
      motivo?: string; tipoRechazo?: string; montoEsperado?: number; completo?: boolean;
    },
  ) {
    await assertPuedeAdministrarPago(req, this.firebase, body?.id);
    return this.payments.reviewPayment({ ...body, revisadoPor: await this.actorDe(req) });
  }

  @ApiOperation({ summary: 'El propietario se acoge a un acuerdo: abono (si hay) y meses cubiertos al día' })
  @Post('agreement-accept')
  async agreementAccept(@Req() req: any, @Body() body: { acuerdoId: string; usuario?: string; comprobanteUrl?: string; firmaTrazos?: any; acepto?: boolean }) {
    // El propietario solo puede acogerse a SUS acuerdos: el usuario sale del
    // token (uid -> mirror/usuarios/<uid>.usuario), no del cuerpo de la petición.
    let usuario = String(body.usuario || '');
    const uid = String(req?.user?.sub || '').replace(/[.#$/\[\]]/g, '_');
    if (uid) {
      try {
        const snap = await this.firebase.db().ref(`mirror/usuarios/${uid}/usuario`).get();
        if (snap.exists() && snap.val()) usuario = String(snap.val());
      } catch {
        /* sin perfil: se usa el del cuerpo y se valida contra el acuerdo */
      }
    }
    const ip = String(req?.headers?.['x-forwarded-for'] || req?.ip || '').split(',')[0].trim();
    return this.payments.acogerseAcuerdo({
      acuerdoId: body.acuerdoId,
      usuario,
      comprobanteUrl: body.comprobanteUrl,
      firmaTrazos: body.firmaTrazos,
      acepto: body.acepto === true,
      ip,
      dispositivo: String(req?.headers?.['user-agent'] || ''),
    });
  }

  @ApiOperation({ summary: 'Finaliza un acuerdo por incumplimiento (admin)' })
  @Post('agreement-breach')
  async agreementBreach(@Req() req: any, @Body() body: { acuerdoId: string; motivo?: string }) {
    const rol = String(req?.user?.rol || '').toLowerCase();
    if (req?.user && !rol.includes('admin')) {
      return { success: false, message: 'Solo la administración puede finalizar un acuerdo.' };
    }
    return this.payments.incumplirAcuerdo({
      acuerdoId: body.acuerdoId,
      motivo: body.motivo,
      usuarioAdmin: String(req?.user?.usuario || req?.user?.sub || ''),
    });
  }

  @ApiOperation({ summary: 'Analizar comprobante con IA (Gemini); la clave no sale al cliente' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        imageBase64: { type: 'string' },
        soloExtraerMonto: { type: 'boolean' },
        tipoRecaudo: { type: 'string', description: 'fondo al que se paga (para validar la cuenta de destino)' },
        validarDestino: { type: 'boolean', description: 'valida que el destino del comprobante coincida con la cuenta del fondo/conjunto' },
      },
      required: ['conjunto', 'imageBase64'],
    },
  })
  @Post('analyze-receipt')
  async analyzeReceipt(
    @Body() body: { conjunto: string; imageBase64: string; soloExtraerMonto?: boolean; tipoRecaudo?: string; validarDestino?: boolean },
  ) {
    return this.payments.analyzeReceipt(body);
  }

  @ApiOperation({
    summary: 'Chat de finanzas con IA (Genkit + Gemini); la clave del conjunto no sale al cliente',
    description:
      'Responde preguntas de finanzas del conjunto. El cliente envía el conjunto, la pregunta ' +
      'y un contexto financiero ya resumido; el backend usa la geminiKey del conjunto.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        question: { type: 'string', description: 'Pregunta del usuario. Vacío = resumen financiero general.' },
        context: { type: 'string', description: 'Contexto financiero ya resumido (datos del conjunto).' },
        year: { type: 'number', description: 'Año consultado (por defecto el actual).' },
        history: {
          type: 'array',
          description: 'Turnos previos de la conversación (máx. 20 se usan).',
          items: { type: 'object', properties: { role: { type: 'string', enum: ['user', 'model'] }, text: { type: 'string' } } },
        },
      },
      required: ['conjunto'],
    },
  })
  @Post('finance-chat')
  async financeChat(
    @Body() body: { conjunto: string; question?: string; context?: string; year?: number; history?: { role: 'user' | 'model'; text: string }[] },
  ) {
    return this.payments.financeChat(body);
  }

  @ApiOperation({ summary: 'Crear preferencia de Mercado Pago; la clave no sale al cliente' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        usuario: { type: 'string' },
        nombre: { type: 'string' },
        meses: { type: 'array', items: { type: 'string' } },
        monto: { type: 'number' },
        concepto: { type: 'string' },
        preferredMethod: { type: 'string', example: 'nequi' },
      },
      required: ['conjunto', 'usuario'],
    },
  })
  @Post('preference')
  async preference(
    @Body()
    body: {
      conjunto: string;
      usuario: string;
      nombre?: string;
      meses?: string[];
      monto?: number;
      concepto?: string;
      preferredMethod?: string;
      periodos?: Array<{ mes: string; anio: number }>;
      anio?: number;
    },
    @Req() req: any,
  ) {
    const pagadoPor = String(req?.user?.rol || '').toLowerCase() === 'inquilino'
      ? await this.assertInquilinoPagaPor(req, body?.usuario)
      : null;
    return this.payments.createPreference({ ...body, pagadoPor });
  }
}
