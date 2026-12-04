import { BadRequestException, Controller, Get, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { HomeService } from './home.service';
import { FirebaseService } from '../firebase/firebase.service';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import { assertConjuntoPermitido, esSuperAdmin } from '../auth/wsp-access.guard';

/**
 * Dashboard de la pantalla Home. El frontend solo pinta lo que devuelve.
 */
@ApiTags('home')
@Controller('home')
export class HomeController {
  constructor(
    private readonly home: HomeService,
    private readonly firebase: FirebaseService,
  ) {}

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
    return this.home.getDashboard({
      role: role || '',
      complex: conjunto,
      username: username || '',
      year: year ? parseInt(year, 10) : new Date().getFullYear(),
      month,
      verTodos: false,
    });
  }
}
