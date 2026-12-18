import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { enviosAutomaticosActivos } from '../common/envios-wsp';
import { errorWhatsapp, errorFechaIngreso } from './telefono.rules';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { UsersService, UserDTO } from './users.service';
import { UsersImportService } from './users-import.service';
import { UsersInviteService } from './users-invite.service';
import { AccesosService } from '../accesos/accesos.service';
import { Public } from '../auth/public.decorator';
import { FirebaseService } from '../firebase/firebase.service';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import { actorDelRequest, assertPuedeGestionar } from '../auth/user-admin.guard-helper';
import { usuariosVisiblesPara } from './usuarios-visibles.rules';
import { esPersonal, esSuperAdmin } from '../auth/user-admin.rules';

/**
 * CRUD de usuarios contra Firebase (RTDB + Auth). Reemplaza las llamadas del
 * frontend a Google Sheets (getUsuarios/addUser/updateUser/deleteUser).
 */
@ApiTags('users')
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly usersImport: UsersImportService,
    private readonly usersInvite: UsersInviteService,
    private readonly firebase: FirebaseService,
    private readonly accesos: AccesosService,
  ) {}

  // ==========================================================================
  // Carga masiva de propietarios (Excel)
  // ==========================================================================

  @ApiOperation({
    summary: 'Descargar plantilla Excel de propietarios (crear o editar)',
    description:
      'mode=create: plantilla vacía con ejemplo. mode=edit: propietarios actuales del conjunto. ' +
      'Solo propietarios; no incluye superAdmin ni contraseña.',
  })
  @ApiQuery({ name: 'conjunto', required: true })
  @ApiQuery({ name: 'mode', required: false, enum: ['create', 'edit'] })
  @Get('import-template')
  async importTemplate(
    @Query('conjunto') conjunto: string,
    @Query('mode') mode?: 'create' | 'edit',
  ) {
    const buffer = await this.usersImport.generateTemplate({
      conjunto: conjunto || '',
      mode: mode === 'edit' ? 'edit' : 'create',
    });
    return {
      success: true,
      fileName: `gopase_${mode === 'edit' ? 'editar' : 'plantilla'}_propietarios.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buffer.toString('base64'),
    };
  }

  @ApiOperation({
    summary: 'Importar propietarios desde Excel (crear/actualizar/eliminar en bloque)',
    description:
      'dryRun=true devuelve el resumen sin aplicar (preview). dryRun=false aplica si no hay errores. ' +
      'Solo rol propietario; nunca toca superAdmin; sin contraseña.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        conjunto: { type: 'string' },
        fileBase64: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
      required: ['conjunto', 'fileBase64'],
    },
  })
  @Post('import')
  async importFile(@Req() req: any, @Body() body: { conjunto: string; fileBase64: string; dryRun?: boolean }) {
    // La carga masiva crea y edita usuarios: solo personal del conjunto o superAdmin.
    if (req?.user && !esSuperAdmin(req.user.rol) && !esPersonal(req.user.rol)) {
      throw new ForbiddenException('Solo la administración puede cargar usuarios.');
    }
    const summary = await this.usersImport.processImport({
      conjunto: body.conjunto || '',
      fileBase64: body.fileBase64 || '',
      dryRun: body.dryRun !== false, // por defecto dry-run (seguro)
    });
    return { success: summary.errores === 0, summary };
  }

  @ApiOperation({ summary: 'Lista de usuarios (opcionalmente filtrada por conjunto)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Get()
  async list(@Req() req: any, @Query('conjunto') conjunto?: string) {
    // Sin ?conjunto=, un usuario que no es superAdmin solo ve su propio conjunto
    // (antes recibía los de toda la plataforma). Con ?conjunto=, el
    // ConjuntoMembershipGuard ya validó que le pertenezca.
    const propio = await conjuntoPropioDelRequest(req, this.firebase);
    if (!conjunto && propio === '') return { success: true, data: [] };
    const data = await this.users.list(conjunto || propio || '');
    // Residentes y vigilante no reciben documento, correo, etc. de los demás (OBS-07).
    const actor = await actorDelRequest(req, this.firebase);
    return { success: true, data: usuariosVisiblesPara(actor, data) };
  }

  @ApiOperation({ summary: 'Crear usuario (RTDB + Firebase Auth)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        usuario: { type: 'string' },
        email: { type: 'string' },
        password: { type: 'string', description: 'Cifrada (XOR), igual que el frontend' },
        nombre: { type: 'string' },
        rol: { type: 'string' },
        documentType: { type: 'string' },
        documentNumber: { type: 'string' },
        phone: { type: 'string' },
        conjunto: { type: 'string' },
        parcela: { type: 'string' },
        placa1: { type: 'string' },
        placa2: { type: 'string' },
        fechaIngreso: { type: 'string' },
      },
      required: ['usuario'],
    },
  })
  @Post()
  async create(@Req() req: any, @Body() body: UserDTO) {
    await assertPuedeGestionar(req, this.firebase, String((body as any)?.usuario || ''), {
      permitirPropio: false,
      nuevoRol: (body as any)?.rol ?? (body as any)?.role,
      nuevoConjunto: (body as any)?.conjunto,
    });
    // El usuario lo arma la app con el nombre: si fue de una cuenta eliminada,
    // se crea con sufijo para no heredar sus pagos ni sus sesiones (OBS-26).
    // El WhatsApp es obligatorio: por ahí recibe sus accesos y avisos.
    const errTel = errorWhatsapp((body as any)?.phone);
    if (errTel) return { success: false, message: errTel };
    // Propietario: la fecha de ingreso es obligatoria (desde ese mes se cobra).
    const errIngreso = errorFechaIngreso((body as any)?.rol ?? (body as any)?.role, (body as any)?.fechaIngreso);
    if (errIngreso) return { success: false, message: errIngreso };
    const conSesion = await this.usersInvite.usuariosConSesion().catch(() => new Set<string>());
    const r = await this.users.create(body, { unico: true, conSesion });
    if (!r.success || !r.usuario) return r;
    // Los accesos ya no se envían solos al crear (refactor, HU-R2.6): la
    // administración los envía a mano desde «Usuario creado» o la ficha
    // (POST /users/:usuario/send-credentials). Solo si los envíos automáticos
    // están activos y la app no pidió lo contrario, se envían como antes.
    if (!enviosAutomaticosActivos() || (body as any)?.enviarAcceso === false) {
      return { ...r, accesoEnviado: false };
    }
    const conjunto = String((body as any)?.conjunto || (body as any)?.complex || '');
    const envio = await this.usersInvite
      .sendCredentials(r.usuario, conjunto)
      .catch(() => ({ success: false, message: 'No se pudo enviar por WhatsApp.' }));
    return { ...r, accesoEnviado: !!envio.success, accesoMensaje: envio.message };
  }

  @ApiOperation({ summary: 'Editar usuario' })
  @Put(':username')
  async update(@Req() req: any, @Param('username') username: string, @Body() body: UserDTO) {
    // Solo uno mismo (sin cambiar rol/conjunto), la administración de su
    // conjunto o el superAdmin. Antes cualquiera podía subirse a superAdmin.
    await assertPuedeGestionar(req, this.firebase, username, {
      permitirPropio: true,
      nuevoRol: (body as any)?.rol ?? (body as any)?.role,
      nuevoConjunto: (body as any)?.conjunto,
    });
    // No se puede dejar a un usuario sin WhatsApp.
    if (body && Object.prototype.hasOwnProperty.call(body, 'phone')) {
      const errTel = errorWhatsapp((body as any).phone);
      if (errTel) return { success: false, message: errTel };
    }
    return this.users.update(username, body);
  }

  @ApiOperation({ summary: 'Eliminar usuario (RTDB + Auth)' })
  @Delete(':username')
  async remove(@Req() req: any, @Param('username') username: string) {
    await assertPuedeGestionar(req, this.firebase, username, { permitirPropio: false });
    return this.users.remove(username);
  }

  // ==========================================================================
  // Invitación por QR y envío de credenciales
  // ==========================================================================

  @ApiOperation({
    summary: 'Genera el link/token de invitación QR del conjunto (admin).',
    description: 'El token es un JWT de 30 días. El link apunta a la pantalla de autoregistro del frontend.',
  })
  @ApiQuery({ name: 'conjunto', required: true })
  @Get('invite-link')
  async getInviteLink(@Query('conjunto') conjunto: string) {
    return this.usersInvite.getInviteLink(conjunto || '');
  }

  @ApiOperation({
    summary: 'Valida un token de invitación QR y devuelve el nombre del conjunto. Público.',
  })
  @Public()
  @Get('invite-validate')
  async validateInviteToken(@Query('token') token: string) {
    return this.usersInvite.validateInviteToken(token || '');
  }

  @ApiOperation({
    summary: 'Autoregistro del propietario usando el token del QR. Público.',
    description: 'Crea la cuenta del propietario con contraseña temporal y devuelve sus credenciales.',
  })
  @Public()
  @Post('self-register')
  async selfRegister(@Body() body: {
    token: string;
    nombre: string;
    email?: string;
    phone?: string;
    documentType?: string;
    documentNumber?: string;
    parcela?: string;
  }) {
    const { token, ...data } = body || {};
    return this.usersInvite.selfRegister(token || '', data);
  }

  // ==========================================================================
  // Solicitudes de registro por QR (aprobación del administrador)
  // ==========================================================================

  /** Conjunto que gestiona el admin (el suyo); el superAdmin lo indica. */
  private async conjuntoAdmin(req: any, pedido?: string): Promise<string> {
    if (req?.user) {
      const rol = String(req.user.rol || '').toLowerCase();
      if (rol !== 'admin' && rol !== 'superadmin') throw new ForbiddenException('Solo la administración gestiona las solicitudes de registro.');
      if (rol === 'admin') {
        const propio = String((await conjuntoPropioDelRequest(req, this.firebase)) || '');
        if (!propio) throw new ForbiddenException('Tu usuario no tiene conjunto.');
        return propio;
      }
    }
    const c = String(pedido || '').trim();
    if (!c) throw new BadRequestException('Indica el conjunto.');
    return c;
  }

  private actor(req: any): string {
    return String(req?.user?.sub || req?.user?.usuario || 'admin');
  }

  // ==========================================================================
  // Accesos: el residente escribe al WhatsApp global y activa su cuenta
  // ==========================================================================

  @ApiOperation({ summary: 'Página de activación: datos del enlace (público).' })
  @Public()
  @Get('activacion/:token')
  async verActivacion(@Param('token') token: string) {
    return this.accesos.verToken(token || '');
  }

  @ApiOperation({ summary: 'Página de activación: crea la clave con el enlace de un solo uso (público).' })
  @Public()
  @Post('activacion/:token')
  async activar(@Param('token') token: string, @Body() body: { clave?: string }) {
    return this.accesos.activar(token || '', String(body?.clave || ''));
  }

  @ApiOperation({ summary: 'Kit de accesos del conjunto (admin): enlace wa.me, mensaje para el grupo, links y seguimiento.' })
  @Get('accesos/kit')
  async kitAccesos(@Req() req: any, @Query('conjunto') conjunto?: string) {
    const c = await this.conjuntoAdmin(req, conjunto);
    const [usuarios, conSesion] = await Promise.all([
      this.users.list(c),
      this.usersInvite.usuariosConSesion().catch(() => new Set<string>()),
    ]);
    return this.accesos.kit(c, usuarios, conSesion);
  }

  @ApiOperation({ summary: 'Links informativos que se agregan a los accesos del conjunto (admin).' })
  @Put('accesos/config')
  async configAccesos(@Req() req: any, @Body() body: { conjunto?: string; links?: unknown }) {
    const c = await this.conjuntoAdmin(req, body?.conjunto);
    return this.accesos.guardarConfig(c, body?.links);
  }

  @ApiOperation({ summary: 'Envío masivo de usuario y clave: cuántos lo recibirían y estado del último envío (admin).' })
  @Get('send-credentials-bulk')
  async envioMasivoPreview(@Req() req: any, @Query('conjunto') conjunto?: string) {
    const c = await this.conjuntoAdmin(req, conjunto);
    return this.usersInvite.previewEnvioMasivo(c, this.actor(req));
  }

  @ApiOperation({ summary: 'Inicia el envío masivo de usuario y clave temporal por WhatsApp (admin). alcance: sin-sesion | todos' })
  @Post('send-credentials-bulk')
  async envioMasivo(@Req() req: any, @Body() body: { conjunto?: string; alcance?: string; link?: string; links?: unknown }) {
    await this.conjuntoAdmin(req, body?.conjunto);
    // Desactivado: WhatsApp restringió el número global por envío masivo a
    // chats nuevos. Los accesos se entregan uno a uno o cuando el residente
    // escribe primero. (El código del envío se conserva en UsersInviteService.)
    return { success: false, message: 'El envío masivo de accesos está desactivado. Envía los accesos uno por uno.' };
  }

  @ApiOperation({ summary: 'Solicitudes de registro por QR del conjunto (admin). estado=pendiente|aprobada|rechazada|todas' })
  @Get('solicitudes')
  async solicitudes(@Req() req: any, @Query('conjunto') conjunto?: string, @Query('estado') estado?: string) {
    const c = await this.conjuntoAdmin(req, conjunto);
    const e = ['pendiente', 'aprobada', 'rechazada', 'todas'].includes(String(estado)) ? (estado as any) : 'pendiente';
    return this.usersInvite.listarSolicitudes(c, e);
  }

  @ApiOperation({ summary: 'Aprobar una solicitud (opcionalmente con datos corregidos). Crea la cuenta y envía credenciales.' })
  @Post('solicitudes/:id/aprobar')
  async aprobarSolicitud(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    const c = await this.conjuntoAdmin(req, body?.conjunto);
    return this.usersInvite.aprobarSolicitud(c, id, body?.cambios, this.actor(req));
  }

  @ApiOperation({ summary: 'Rechazar una solicitud (motivo opcional; se avisa por WhatsApp).' })
  @Post('solicitudes/:id/rechazar')
  async rechazarSolicitud(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    const c = await this.conjuntoAdmin(req, body?.conjunto);
    return this.usersInvite.rechazarSolicitud(c, id, body?.motivo, this.actor(req));
  }

  @ApiOperation({ summary: '¿Los registros por QR requieren aprobación? (admin)' })
  @Get('registro-config')
  async registroConfig(@Req() req: any, @Query('conjunto') conjunto?: string) {
    const c = await this.conjuntoAdmin(req, conjunto);
    return { success: true, conjunto: c, ...(await this.usersInvite.getRegistroConfig(c)) };
  }

  @ApiOperation({ summary: 'Activar/desactivar la aprobación de registros por QR (admin).' })
  @Post('registro-config')
  async guardarRegistroConfig(@Req() req: any, @Body() body: any) {
    const c = await this.conjuntoAdmin(req, body?.conjunto);
    return this.usersInvite.setRegistroConfig(c, body?.requiereAprobacion !== false);
  }

  @ApiOperation({
    summary: 'Lista usuarios del conjunto que nunca han iniciado sesión.',
  })
  @ApiQuery({ name: 'conjunto', required: true })
  @Get('never-logged')
  async neverLoggedIn(@Query('conjunto') conjunto: string) {
    return this.usersInvite.neverLoggedIn(conjunto || '');
  }

  @ApiOperation({
    summary: 'Genera un acceso temporal para un propietario (admin). Resetea su contraseña y devuelve las nuevas credenciales una sola vez.',
    description: 'No expone la contraseña actual. Siempre es un reset a una clave aleatoria segura con mustChangePassword=true.',
  })
  @Post(':username/temp-access')
  async generateTempAccess(@Req() req: any, @Param('username') username: string) {
    // Resetea la clave y la devuelve: solo la administración del conjunto.
    await assertPuedeGestionar(req, this.firebase, username || '', { permitirPropio: false });
    return this.usersInvite.generateTempAccess(username || '');
  }

  @ApiOperation({
    summary: 'Envía las credenciales de un usuario por WhatsApp.',
    description: 'Envía usuario + contraseña temporal al número registrado del propietario.',
  })
  @Post(':username/send-credentials')
  async sendCredentials(
    @Req() req: any,
    @Param('username') username: string,
    @Query('conjunto') conjunto: string,
  ) {
    await assertPuedeGestionar(req, this.firebase, username || '', { permitirPropio: false });
    return this.usersInvite.sendCredentials(username || '', conjunto || '');
  }
}
