import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  GoneException,
} from '@nestjs/common';
import { enviosAutomaticosActivos, MENSAJE_ENVIOS_DESACTIVADOS } from '../common/envios-wsp';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { NotificationsService } from './notifications.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { Public } from '../auth/public.decorator';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { BadRequestException } from '@nestjs/common';
import {
  assertConjuntoPermitido,
  esSuperAdmin,
  WspAccessGuard,
  WspRoles,
} from '../auth/wsp-access.guard';
import { DIAS_ENTRE_RECORDATORIOS, enHorario, planRecordatorios, textoProximaFranja } from './recordatorios.rules';

class DebtorDto {
  @ApiProperty({ example: 'Juan Pérez' })
  nombre: string;

  @ApiProperty({ example: '573001112233' })
  telefono: string;

  @ApiPropertyOptional({ example: 'Marzo' })
  mes?: string;

  @ApiPropertyOptional({ example: '2026' })
  anio?: string;
}

class NotifyDebtorsDto {
  @ApiProperty({ description: 'Plantilla del mensaje (soporta {nombre}, {mes}, {año}).' })
  mensaje: string;

  @ApiProperty({ type: [DebtorDto], description: 'Destinatarios del recordatorio.' })
  destinatarios: DebtorDto[];

  @ApiPropertyOptional({
    description:
      'Conjunto del admin que notifica. Enruta el envío a su sesión de WhatsApp vinculada.',
    example: 'Villa Mayra',
  })
  conjunto?: string;
}

class ReceiptDataDto {
  @ApiProperty({ example: 60000 })
  monto: number | string;

  @ApiPropertyOptional({ example: 'Confirmado' })
  estado?: string;

  @ApiPropertyOptional({ example: '2026-03-15' })
  fecha?: string;

  @ApiPropertyOptional()
  tipo?: string;

  @ApiPropertyOptional({ example: 'Administración Marzo 2026' })
  concepto?: string;

  @ApiPropertyOptional({ example: 'Juan Pérez' })
  propietario?: string;

  @ApiPropertyOptional({ example: 'Villa Mayra' })
  conjunto?: string;

  @ApiPropertyOptional()
  referencia?: string;

  @ApiPropertyOptional()
  titulo?: string;
}

class SendReceiptDto {
  @ApiPropertyOptional({
    example: '573001112233',
    description: 'Teléfono destino. Con pagoIds es opcional: se usa el del propietario.',
  })
  telefono: string;

  @ApiPropertyOptional({
    type: [String],
    description:
      'Ids de los pagos (del mismo propietario) para generar UN recibo en el servidor con los datos reales. Recomendado sobre `receipt`.',
  })
  pagoIds?: string[];

  @ApiPropertyOptional()
  caption?: string;

  @ApiPropertyOptional({ description: 'URL de la imagen del comprobante.' })
  imageUrl?: string;

  @ApiPropertyOptional({ description: 'Imagen del comprobante en base64.' })
  imageBase64?: string;

  @ApiPropertyOptional({ type: ReceiptDataDto })
  receipt?: ReceiptDataDto;

  @ApiPropertyOptional({
    description:
      'Conjunto del admin. Enruta el envío a su sesión de WhatsApp vinculada.',
    example: 'Villa Mayra',
  })
  conjunto?: string;
}

class NotifyNewsDto {
  @ApiPropertyOptional({ description: 'Título de la noticia (para el log).' })
  titulo?: string;

  @ApiProperty({ description: 'Texto a enviar (caption si hay imagen). Soporta {nombre}.' })
  texto: string;

  @ApiPropertyOptional({ description: 'URL de la imagen a adjuntar (Drive).' })
  imageUrl?: string;

  @ApiProperty({ type: [DebtorDto], description: 'Destinatarios de la noticia.' })
  destinatarios: DebtorDto[];

  @ApiPropertyOptional({
    description: 'Conjunto del admin. Enruta el envío a su sesión de WhatsApp vinculada.',
    example: 'Villa Mayra',
  })
  conjunto?: string;
}

@ApiTags('notifications')
@Controller('notifications')
// Solo status/ping/wake son públicos (cold start de Render). Los envíos y el
// disparo manual exigen JWT de admin/superAdmin (WspAccessGuard): antes
// cualquiera con la URL podía enviar mensajes desde el número de un conjunto.
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly whatsapp: WhatsappService,
    private readonly firebase: FirebaseService,
    private readonly config: ConfigService,
    private readonly payments: PaymentsService,
  ) {}

  /**
   * Los envíos masivos del conjunto (recordatorios, mora, noticias) salen SOLO
   * por el número del conjunto, nunca por el de GoPase. Sin número vinculado se
   * rechaza con un mensaje claro en vez de encolarlo.
   */
  private exigirWhatsappDelConjunto(conjunto: unknown): void {
    const c = String(conjunto ?? '').trim();
    if (!c) throw new BadRequestException('Indica el conjunto.');
    if (!this.whatsapp.conjuntoVinculado(c)) {
      throw new ConflictException(
        'El WhatsApp del conjunto no está vinculado. Vincúlalo en Configuración → WhatsApp: los recordatorios y noticias salen desde el número del conjunto.',
      );
    }
  }

  /**
   * ¿`telefono` es de un superAdmin? Únicos destinos permitidos para un admin
   * que envía por la sesión GLOBAL (comprobante de pago de su suscripción).
   * Fuentes: env SUPERADMIN_PHONE y los usuarios con rol superAdmin.
   */
  private async esTelefonoSuperAdmin(telefono: string): Promise<boolean> {
    const ult10 = (t: unknown) => String(t ?? '').replace(/\D/g, '').slice(-10);
    const objetivo = ult10(telefono);
    if (objetivo.length < 10) return false;
    const env = String(this.config.get<string>('SUPERADMIN_PHONE', '') || '')
      .split(',')
      .map(ult10)
      .filter(Boolean);
    if (env.includes(objetivo)) return true;
    const usuarios = await this.firebase.liveValues<any>('mirror/usuarios');
    return usuarios.some(
      (u) => String(u?.rol || '').toLowerCase() === 'superadmin' && ult10(u?.phone) === objetivo,
    );
  }

  /**
   * Estado de salud: si WhatsApp está conectado. Si se pasa `conjunto`, reporta
   * la sesión de ESE conjunto (o la por defecto como fallback); si no, la por
   * defecto. Esto es clave: un conjunto puede tener su propia sesión vinculada
   * aunque la sesión global no lo esté.
   */
  @ApiOperation({ summary: 'Estado de salud (WhatsApp conectado, por conjunto)' })
  @ApiQuery({ name: 'conjunto', required: false })
  @Public()
  @Get('status')
  status(@Query('conjunto') conjunto?: string) {
    const ready = conjunto
      ? this.whatsapp.isReady(conjunto) || this.whatsapp.isReady()
      : this.whatsapp.isReady();
    return {
      whatsappReady: ready,
      conjunto: conjunto || null,
      timestamp: new Date().toISOString(),
    };
  }

  /** Dispara el chequeo manualmente (útil para pruebas). */
  @ApiOperation({ summary: 'Dispara el chequeo de pagos pendientes (manual)' })
  @Post('run')
  @UseGuards(WspAccessGuard)
  @WspRoles('superadmin')
  async run() {
    if (!enviosAutomaticosActivos()) throw new GoneException(MENSAJE_ENVIOS_DESACTIVADOS);
    await this.notifications.checkAndNotify('manual');
    return { ok: true, message: 'Chequeo ejecutado' };
  }

  /**
   * "Despierta" el servicio (Render Free) y agenda el chequeo de pagos
   * pendientes. Responde de inmediato sin esperar a WhatsApp: el chequeo se
   * ejecuta en cuanto la conexión esté lista. Pensado para llamarse
   * fire-and-forget cuando un propietario registra un pago.
   * Se expone en GET y POST para facilitar el llamado desde cualquier cliente.
   */
  @ApiOperation({ summary: 'Despierta el servicio y agenda el chequeo (GET)' })
  @Public()
  @Get('wake')
  wakeGet() {
    this.notifications.scheduleWake();
    return { ok: true, message: 'Servicio despierto, chequeo agendado' };
  }

  @ApiOperation({ summary: 'Despierta el servicio y agenda el chequeo (POST)' })
  @Public()
  @Post('wake')
  wakePost() {
    this.notifications.scheduleWake();
    return { ok: true, message: 'Servicio despierto, chequeo agendado' };
  }

  /**
   * SOLO despierta el servicio (Render Free), SIN agendar el chequeo de pagos
   * pendientes. Pensado para el flujo de confirmar un pago: el admin solo
   * necesita que el servicio esté vivo para enviar el recibo, no recibir la
   * notificación de "pagos pendientes por aprobar".
   */
  @ApiOperation({ summary: 'Despierta el servicio SIN agendar el chequeo (GET)' })
  @Public()
  @Get('ping')
  pingGet() {
    return { ok: true, whatsappReady: this.whatsapp.isReady(), message: 'Servicio despierto' };
  }

  @ApiOperation({ summary: 'Despierta el servicio SIN agendar el chequeo (POST)' })
  @Public()
  @Post('ping')
  pingPost() {
    return { ok: true, whatsappReady: this.whatsapp.isReady(), message: 'Servicio despierto' };
  }

  /**
   * Envía recordatorios de cobro a los deudores enviados por el frontend.
   * Responde de inmediato (fire-and-forget) porque el envío con delay entre
   * mensajes puede tardar y el servicio puede estar despertando (Render).
   */
  @ApiOperation({
    summary: 'Envía recordatorios de cobro a deudores',
    description: 'Fire-and-forget: responde de inmediato y envía con pausa entre mensajes.',
  })
  @Post('notify-debtors')
  @UseGuards(WspAccessGuard)
  async notifyDebtors(@Req() req: any, @Body() body: NotifyDebtorsDto) {
    if (!enviosAutomaticosActivos()) throw new GoneException(MENSAJE_ENVIOS_DESACTIVADOS);
    await assertConjuntoPermitido(req, this.firebase, body?.conjunto);
    this.exigirWhatsappDelConjunto(body?.conjunto);
    // Encola (persistido) y responde de inmediato; el envío sigue en segundo plano.
    return this.notifications.notifyDebtors(body, String(req.user?.sub || ''));
  }

  /**
   * Recordatorio de mora: cada deudor recibe un mensaje con SUS meses vencidos
   * y su total (1 mes, 2 meses, o 3+ con oferta de acuerdo de pago). Los
   * destinatarios y los textos se calculan aquí con los datos reales (no los
   * manda el cliente); el cliente solo puede ajustar las plantillas y elegir a
   * quiénes (usuarios).
   */
  /**
   * Arma el plan del recordatorio de mora: a quién se le envía hoy, a quién
   * no (y por qué) y quiénes quedan para mañana por el cupo del número.
   * Ver notifications/recordatorios.rules.
   */
  private async planMora(conjunto: string, body: { usuarios?: string[]; plantillas?: { uno?: string; dos?: string; acuerdo?: string } }) {
    let deudores = await this.payments.getDeudoresMora(conjunto, { plantillas: body?.plantillas });
    if (Array.isArray(body?.usuarios)) {
      const elegidos = new Set(body.usuarios.map((u) => String(u).toLowerCase()));
      deudores = deudores.filter((d) => elegidos.has(String(d.username).toLowerCase()));
    }
    const ctx = await this.payments.contextoRecordatorios(conjunto);
    const cupo = await this.whatsapp.cupoHoy(conjunto, 'soloConjunto');
    const plan = planRecordatorios(deudores, { ...ctx, cupo: cupo.disponibles });
    const resumen = (d: { username: string; name: string }) => ({ username: d.username, name: d.name });
    return {
      plan,
      vista: {
        enviarHoy: plan.enviar.map(resumen),
        omitidos: plan.omitidos,
        manana: plan.manana.map(resumen),
        cupo: { disponibles: cupo.disponibles, topeMasivoDia: cupo.topeMasivoDia },
        enHorario: enHorario(),
        proximaFranja: textoProximaFranja(),
        diasEntreRecordatorios: DIAS_ENTRE_RECORDATORIOS,
      },
    };
  }

  @ApiOperation({ summary: 'Vista previa del recordatorio de mora: quién lo recibe hoy, quién no y por qué' })
  @Post('notify-debtors-mora/preview')
  @UseGuards(WspAccessGuard)
  async previewDebtorsMora(@Req() req: any, @Body() body: { conjunto?: string; usuarios?: string[] }) {
    const conjunto = String(body?.conjunto ?? '').trim();
    if (!conjunto) throw new BadRequestException('Indica el conjunto.');
    await assertConjuntoPermitido(req, this.firebase, conjunto);
    const { vista } = await this.planMora(conjunto, { usuarios: body?.usuarios });
    return { success: true, data: vista };
  }

  /**
   * Recordatorio de mora: cada deudor recibe un mensaje con SUS meses vencidos
   * y su total (1 mes, 2 meses, o 3+ con oferta de acuerdo de pago). Los
   * destinatarios y los textos se calculan aquí con los datos reales (no los
   * manda el cliente); el cliente solo puede ajustar las plantillas y elegir a
   * quiénes (usuarios).
   *
   * Para cuidar el número del conjunto: máximo un recordatorio por deudor cada
   * 7 días, nunca a quien tiene un pago por confirmar o un acuerdo al día, solo
   * en horario (lun–sáb 8–19) y hasta el cupo masivo del día; el resto, mañana.
   */
  @ApiOperation({ summary: 'Recordatorio de mora personalizado por deudor (meses, total y acuerdo de pago)' })
  @Post('notify-debtors-mora')
  @UseGuards(WspAccessGuard)
  async notifyDebtorsMora(
    @Req() req: any,
    @Body() body: { conjunto?: string; usuarios?: string[]; plantillas?: { uno?: string; dos?: string; acuerdo?: string } },
  ) {
    if (!enviosAutomaticosActivos()) throw new GoneException(MENSAJE_ENVIOS_DESACTIVADOS);
    const conjunto = String(body?.conjunto ?? '').trim();
    if (!conjunto) throw new BadRequestException('Indica el conjunto.');
    await assertConjuntoPermitido(req, this.firebase, conjunto);
    this.exigirWhatsappDelConjunto(conjunto);
    const { plan, vista } = await this.planMora(conjunto, body);
    const r = await this.notifications.notifyMensajes(
      {
        conjunto,
        soloEnHorario: true,
        destinatarios: plan.enviar.map((d) => ({ nombre: d.name, telefono: d.phone, texto: d.mensaje })),
      },
      String(req.user?.sub || ''),
    );
    if (r.total > 0 && !r.duplicado) {
      await this.payments.marcarRecordados(conjunto, plan.enviar.map((d) => d.username), r.jobId).catch(() => undefined);
    }
    const partes: string[] = [];
    if (r.total > 0) {
      partes.push(
        vista.enHorario
          ? `Se enviarán ${r.total} recordatorio${r.total === 1 ? '' : 's'} con pausa entre cada uno.`
          : `Fuera de horario: ${r.total} recordatorio${r.total === 1 ? '' : 's'} quedan programados para ${vista.proximaFranja}.`,
      );
    } else if (!r.duplicado) {
      partes.push('Hoy no sale ningún recordatorio.');
    }
    if (vista.omitidos.length) partes.push(`${vista.omitidos.length} omitido${vista.omitidos.length === 1 ? '' : 's'}.`);
    if (vista.manana.length) partes.push(`${vista.manana.length} quedan pendientes por el cupo diario del número: vuelve a enviar mañana y les llegará primero.`);
    return {
      ...r,
      message: r.duplicado ? r.message : partes.join(' '),
      omitidos: vista.omitidos.length,
      manana: vista.manana.length,
      programado: !vista.enHorario && r.total > 0,
    };
  }

  /**
   * Envía el recibo (imagen del comprobante) a un propietario por WhatsApp.
   * Se espera el resultado para poder informar al administrador si el envío
   * falló o si el propietario no tiene teléfono.
   */
  @ApiOperation({ summary: 'Envía el recibo (imagen) a un propietario por WhatsApp' })
  @Post('send-receipt')
  @UseGuards(WspAccessGuard)
  async sendReceipt(@Req() req: any, @Body() body: SendReceiptDto) {
    // Recibo armado en el servidor desde los pagos reales (un solo recibo para
    // varios meses). El conjunto y el teléfono salen de los datos, no del cliente.
    if (Array.isArray(body?.pagoIds) && body.pagoIds.length > 0) {
      const r = await this.payments.buildReceiptData(body.pagoIds);
      if (!r.ok) throw new BadRequestException(r.message);
      await assertConjuntoPermitido(req, this.firebase, r.conjunto);
      let telefono = String(body.telefono || '').trim();
      if (!telefono) {
        const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
        const key = r.usuario.replace(/[.#$/\[\]]/g, '_');
        telefono = String(usuarios[key]?.phone ?? '').trim();
      }
      return this.notifications.sendReceipt({
        telefono,
        caption: body.caption,
        receipt: r.data,
        conjunto: r.conjunto,
      });
    }
    // Sin conjunto = sesión GLOBAL de goPase. Un admin solo puede usarla para
    // enviar el comprobante de su suscripción a un superAdmin.
    const global = !String(body?.conjunto ?? '').trim();
    const permitirGlobal = global && (await this.esTelefonoSuperAdmin(body?.telefono));
    if (global && !permitirGlobal && !esSuperAdmin(req)) {
      throw new ForbiddenException('Por la sesión global solo se puede escribir al administrador general.');
    }
    await assertConjuntoPermitido(req, this.firebase, body?.conjunto, { permitirGlobal });
    return this.notifications.sendReceipt(body);
  }

  /**
   * Difunde una noticia del conjunto por WhatsApp (imagen opcional + texto como
   * caption) a una lista de destinatarios. Fire-and-forget: responde de
   * inmediato y envía con pausa entre mensajes.
   */
  @ApiOperation({ summary: 'Difunde una noticia del conjunto por WhatsApp' })
  @Post('notify-news')
  @UseGuards(WspAccessGuard)
  async notifyNews(@Req() req: any, @Body() body: NotifyNewsDto) {
    if (!enviosAutomaticosActivos()) throw new GoneException(MENSAJE_ENVIOS_DESACTIVADOS);
    await assertConjuntoPermitido(req, this.firebase, body?.conjunto);
    this.exigirWhatsappDelConjunto(body?.conjunto);
    return this.notifications.notifyNews(body, String(req.user?.sub || ''));
  }

  /** Avance de un envío masivo (estado por destinatario, sin los textos). */
  @ApiOperation({ summary: 'Estado de un envío masivo (lote de la cola)' })
  @Get('jobs/:id')
  @UseGuards(WspAccessGuard)
  async job(@Req() req: any, @Param('id') id: string) {
    const job = await this.notifications.getJob(id);
    if (!job) throw new NotFoundException('Envío no encontrado.');
    await assertConjuntoPermitido(req, this.firebase, job.conjunto, { permitirGlobal: false });
    const { firma, items, ...resumen } = job;
    return {
      ...resumen,
      items: items.map(({ texto, ...it }) => it),
    };
  }
}
