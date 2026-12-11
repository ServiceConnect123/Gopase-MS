import { Body, Controller, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator';
import { RecuperarService } from './recuperar.service';

/** Recuperar el acceso sin la administración: código por WhatsApp (sin sesión). */
@ApiTags('auth')
@Controller('auth/recuperar')
export class RecuperarController {
  constructor(private readonly recuperar: RecuperarService) {}

  @ApiOperation({ summary: 'Pide un código por WhatsApp (respuesta igual exista o no la cuenta)' })
  @Public()
  @Post()
  solicitar(@Body() body: any) {
    return this.recuperar.solicitar(String(body?.identificador || ''));
  }

  @ApiOperation({ summary: 'Confirma el código y pone la contraseña nueva' })
  @Public()
  @Post('confirmar')
  confirmar(@Body() body: any) {
    return this.recuperar.confirmar(String(body?.identificador || ''), String(body?.codigo || ''), String(body?.nueva || ''));
  }
}
