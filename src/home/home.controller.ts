import { BadRequestException, Controller, ForbiddenException, Get, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { HomeService } from './home.service';
import { FirebaseService } from '../firebase/firebase.service';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import { assertConjuntoPermitido, esSuperAdmin } from '../auth/wsp-access.guard';
import { PaymentsService } from '../payments/payments.service';
import { CuotaService } from '../cuota/cuota.service';
import { PLANTILLAS_MORA } from '../payments/recordatorio-mora.rules';
import { filtrarListaPagos } from '../payments/lista-filtros.rules';

/**
 * Dashboard de la pantalla Home. El frontend solo pinta lo que devuelve.
 */
@ApiTags('home')
@Controller('home')
export class HomeController {
  constructor(
    private readonly home: HomeService,
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly cuota: CuotaService,
  ) {}

  @ApiOperation({
    summary: 'Inicio de la administración en una sola petición',
    description:
      'Junta lo que el Inicio pedía por separado (dashboard, finance-summary, debtors-mora, cuota/config y ' +
      'pagos por confirmar). Mismas respuestas que esos endpoints. Solo administración del conjunto o superAdmin.',
  })
  @ApiQuery({ name: 'conjunto', required: false, description: 'SuperAdmin: obligatorio. Admin: el suyo.' })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({ name: 'username', required: false })
  @Get('inicio-admin')
  async inicioAdmin(
    @Req() req: any,
    @Query('conjunto') conjuntoQ?: string,
    @Query('year') year?: string,
    @Query('month') month?: string,
    @Query('username') username?: string,
  ) {
    let conjunto = String(conjuntoQ || '').trim();
    let role = 'admin';
    if (req?.user) {
      const rol = String(req.user.rol || '').toLowerCase();
      if (esSuperAdmin(req)) {
        role = 'superAdmin';
        if (!conjunto) throw new BadRequestException('Elige un conjunto para ver esta información.');
      } else if (rol === 'admin') {
        conjunto = String((await conjuntoPropioDelRequest(req, this.firebase)) ?? '').trim();
        if (!conjunto) throw new ForbiddenException('Tu usuario no tiene conjunto.');
      } else {
        throw new ForbiddenException('Solo la administración.');
      }
    }
    const anio = year ? parseInt(year, 10) : new Date().getFullYear();
    const parte = async <T>(f: () => Promise<T>): Promise<T | { success: false; message: string }> => {
      try {
        return await f();
      } catch (e: any) {
        return { success: false, message: e?.message || 'No se pudo cargar.' };
      }
    };
    const [dashboard, finance, mora, cuotaConfig, porConfirmar] = await Promise.all([
      parte(() => this.home.getDashboard({ role, complex: conjunto, username: username || '', year: anio, month, verTodos: false })),
      parte(async () => ({ success: true, ...(await this.payments.getFinanceSummary(conjunto, anio, false)) })),
      parte(async () => ({ success: true, data: await this.payments.getDeudoresMora(conjunto, { onlyWithPhone: false }), plantillas: PLANTILLAS_MORA })),
      parte(() => this.cuota.getConfig(conjunto)),
      parte(async () => ({ success: true, data: filtrarListaPagos(await this.payments.getPaymentsList(conjunto, 0, false), { estado: 'por_confirmar' }) })),
    ]);
    return { success: true, conjunto, dashboard, finance, mora, cuotaConfig, porConfirmar };
  }

  @ApiOperation({
    summary: 'Dashboard de Home (usuarios + estados de pago + vigilante en turno)',
    description:
      'Devuelve la data ya calculada según el rol: admin recibe la lista de ' +
      'usuarios con su estado de pago; propietario recibe su estado por mes.',
  })
  @ApiQuery({ name: 'role', required: true })
  @ApiQuery({ name: 'complex', required: false })
  @ApiQuery({ name: 'username', required: false })
  @ApiQuery({ name: 'year', required: false, type: Number })
  @ApiQuery({ name: 'month', required: false })
  @ApiQuery({
    name: 'superAdmin',
    required: false,
    description:
      "Ignorado: ya no hay vista global. El superAdmin siempre opera sobre 'complex' " +
      'como la administración de ese conjunto.',
  })
  @Get('dashboard')
  async dashboard(
    @Req() req: any,
    @Query('role') role: string,
    @Query('complex') complex?: string,
    @Query('username') username?: string,
    @Query('year') year?: string,
    @Query('month') month?: string,
    @Query('superAdmin') superAdmin?: string,
  ) {
    // Solo datos del conjunto en sesión: el superAdmin debe indicar uno y el
    // resto solo puede pedir un conjunto al que pertenece (antes `complex` no
    // pasaba por el guard de pertenencia, que solo mira `conjunto`).
    let conjunto = String(complex || '').trim();
    if (req?.user) {
      if (esSuperAdmin(req)) {
        if (!conjunto) throw new BadRequestException('Elige un conjunto para ver esta información.');
      } else if (conjunto) {
        await assertConjuntoPermitido(req, this.firebase, conjunto);
      } else {
        conjunto = String((await conjuntoPropioDelRequest(req, this.firebase)) ?? '').trim();
      }
    }
    void superAdmin; // compat: el parámetro se sigue aceptando pero ya no abre la vista global
    // El rol sale de la sesión, no del parámetro: con ?role=admin la portería
    // (o un inquilino) recibía los montos y el estado de cartera de todos (OBS-29).
    const rolSesion = esSuperAdmin(req) ? 'superAdmin' : String(req?.user?.rol || '').trim().toLowerCase();
    return this.home.getDashboard({
      role: (req?.user && rolSesion) || role || '',
      complex: conjunto,
      username: username || '',
      year: year ? parseInt(year, 10) : new Date().getFullYear(),
      month,
      verTodos: false,
    });
  }
}
