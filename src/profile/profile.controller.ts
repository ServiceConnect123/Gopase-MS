import { Body, Controller, Get, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ProfileService } from './profile.service';
import { FirebaseService } from '../firebase/firebase.service';
import { assertPuedeGestionar } from '../auth/user-admin.guard-helper';
import { AuthLoginService } from '../auth/auth-login.service';
import { exigeClaveActual } from '../auth/clave-actual.rules';

class UpdateProfileDto {
  @ApiProperty({ example: 'wilmerhernandez', description: 'Usuario (uid).' })
  username: string;

  @ApiPropertyOptional() nombre?: string;
  @ApiPropertyOptional() email?: string;
  @ApiPropertyOptional() phone?: string;
  @ApiPropertyOptional() docType?: string;
  @ApiPropertyOptional() docNum?: string;
  @ApiPropertyOptional() parcela?: string;
  @ApiPropertyOptional() placa1?: string;
  @ApiPropertyOptional() placa2?: string;
  @ApiPropertyOptional({ description: 'Nueva contraseña (>=6). Si se envía, se cambia en Firebase Auth.' })
  newPassword?: string;
  @ApiPropertyOptional({
    description: 'Contraseña actual. Obligatoria al cambiar la propia contraseña (salvo con clave temporal).',
  })
  currentPassword?: string;
}

/**
 * Perfil de usuario contra Firebase (RTDB + Auth). No usa Sheets.
 */
@ApiTags('profile')
@Controller('profile')
export class ProfileController {
  constructor(
    private readonly profile: ProfileService,
    private readonly firebase: FirebaseService,
    private readonly authLogin: AuthLoginService,
  ) {}

  @ApiOperation({ summary: 'Obtiene el perfil del usuario (desde Firebase RTDB)' })
  @ApiQuery({ name: 'username', required: true })
  @Get()
  async get(@Req() req: any, @Query('username') username: string) {
    // Solo el propio usuario, la administración de su conjunto o el superAdmin.
    await assertPuedeGestionar(req, this.firebase, username || '', { permitirPropio: true });
    const profile = await this.profile.getProfile(username || '');
    return { success: !!profile, profile };
  }

  @ApiOperation({
    summary: 'Actualiza el perfil (RTDB + Auth)',
    description: 'Guarda los campos editables en el RTDB, sincroniza el nombre en Auth y, si se envía newPassword, cambia la contraseña.',
  })
  @Post('update')
  async update(@Req() req: any, @Body() body: UpdateProfileDto) {
    const { username, newPassword, currentPassword, ...changes } = body || ({} as UpdateProfileDto);
    // Antes se aceptaba cualquier username: un usuario podía cambiarle la
    // contraseña a otro (incluido el superAdmin).
    await assertPuedeGestionar(req, this.firebase, username || '', { permitirPropio: true });
    // OBS-44: para cambiar la propia contraseña hay que escribir la actual
    // (salvo en el primer ingreso con clave temporal). Se valida antes de
    // guardar cualquier dato del perfil.
    if (newPassword) {
      const actorUid = req?.user ? String(req.user.sub ?? req.user.usuario ?? '') : '';
      const mustChangePassword = actorUid ? await this.tieneClaveTemporal(username) : false;
      if (exigeClaveActual({ actorUid, objetivo: username || '', mustChangePassword, newPassword })) {
        const v = await this.authLogin.verificarClaveActual(String(username).trim(), String(currentPassword || ''));
        if (!v.ok) return { success: false, message: v.message };
      }
    }
    return this.profile.updateProfile(username, changes, newPassword);
  }

  /** La cuenta tiene la marca de clave temporal (primer ingreso). */
  private async tieneClaveTemporal(username: string): Promise<boolean> {
    try {
      const record = await this.firebase.auth().getUser(String(username || '').trim());
      return !!(record.customClaims as any)?.mustChangePassword;
    } catch {
      return false;
    }
  }
}
