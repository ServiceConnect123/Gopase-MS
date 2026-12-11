import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as QRCode from 'qrcode';
import sharp from 'sharp';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { AvisosService } from '../avisos/avisos.service';
import { frontendUrl } from '../common/app-env';
import type { ImagenPdf } from '../payments/pdf/pdf-mini';
import { pdfPazYSalvo } from './paz-y-salvo-pdf';
import { estadoDocumentoAcuerdo } from '../agreements/acuerdo-documento.rules';
import {
  Elegibilidad,
  codigoValido,
  estadoCertificado,
  evaluarElegibilidad,
  fechaISO,
  fechaLarga,
  nombreMes,
  nombreReservado,
  numeroCertificado,
  nuevoCodigo,
  pagadoHasta,
  venceEl,
} from './paz-y-salvo.rules';

/**
 * Paz y salvo de una unidad.
 *
 *   mirror/pazysalvo/{CODIGO}                       -> certificado expedido
 *     { codigo, numero, conjunto, usuario, nombre, unidad, expedido, vence,
 *       expedidoPor, expedidoPorRol, solicitadoPara, creadoEn, anulado? }
 *   mirror/pazysalvoConsecutivo/{conjuntoKey}/{año} -> último consecutivo
 *
 * Mientras un certificado siga vigente se vuelve a entregar el mismo (no se
 * gasta otro consecutivo), siempre que la unidad siga cumpliendo las reglas.
 */

const RUTA = 'mirror/pazysalvo';
const RUTA_CONSECUTIVO = 'mirror/pazysalvoConsecutivo';
const safeKey = (raw: unknown) => String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

export interface EstadoPazYSalvo extends Elegibilidad {
  usuario: string;
  nombre: string;
  unidad: string;
  vigente: { codigo: string; numero: string; expedido: string; vence: string } | null;
}

@Injectable()
export class PazYSalvoService {
  private readonly logger = new Logger(PazYSalvoService.name);
  private readonly urlBase: string;

  constructor(
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly avisos: AvisosService,
    config: ConfigService,
  ) {
    this.urlBase = frontendUrl(config.get<string>('FRONTEND_URL'));
  }

  urlVerificacion(codigo: string): string {
    return `${this.urlBase}/verificar/${codigo}`;
  }

  private async certificados(): Promise<any[]> {
    try {
      return await this.firebase.liveValues<any>(RUTA);
    } catch {
      return [];
    }
  }

  /** Último certificado vigente de la unidad, si hay. */
  private async vigenteDe(usuario: string, hoy: Date): Promise<any | null> {
    const lista = (await this.certificados())
      .filter((c) => norm(c?.usuario) === norm(usuario) && estadoCertificado(c, hoy) === 'vigente')
      .sort((a, b) => String(b.creadoEn || '').localeCompare(String(a.creadoEn || '')));
    return lista[0] || null;
  }

  async estado(usuario: string, hoy: Date = new Date()): Promise<EstadoPazYSalvo> {
    const d = await this.payments.datosPazYSalvo(usuario, hoy);
    if (!d) throw new NotFoundException('No encontramos esa unidad.');
    const eleg = evaluarElegibilidad({
      estadoCuenta: d.cuenta.estado,
      mesesMora: d.cuenta.mesesMora.length,
      pagosPorConfirmar: d.pagosPorConfirmar,
      acuerdos: d.acuerdos,
      cuotasExtra: d.cuotasExtra,
    });
    const v = eleg.elegible ? await this.vigenteDe(d.usuario.usuario, hoy) : null;
    return {
      ...eleg,
      usuario: d.usuario.usuario,
      nombre: String(d.usuario.nombre || d.usuario.usuario),
      unidad: String(d.usuario.parcela || ''),
      vigente: v ? { codigo: v.codigo, numero: v.numero, expedido: v.expedido, vence: v.vence } : null,
    };
  }

  /** Imagen de la marca (data URL PNG: logo, firma, sello) → píxeles para el PDF. */
  private async logoPdf(dataUrl: string, max = 240): Promise<ImagenPdf | null> {
    const m = /^data:image\/[a-z+]+;base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!m) return null;
    try {
      const { data, info } = await sharp(Buffer.from(m[1], 'base64'))
        .resize(max, max, { fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const px = info.width * info.height;
      const rgb = Buffer.alloc(px * 3);
      const alfa = Buffer.alloc(px);
      for (let i = 0; i < px; i++) {
        rgb[i * 3] = data[i * 4];
        rgb[i * 3 + 1] = data[i * 4 + 1];
        rgb[i * 3 + 2] = data[i * 4 + 2];
        alfa[i] = data[i * 4 + 3];
      }
      return { ancho: info.width, alto: info.height, rgb, alfa };
    } catch (e: any) {
      this.logger.warn(`Logo no legible para el paz y salvo: ${e?.message || e}`);
      return null;
    }
  }

  private async siguienteConsecutivo(conjunto: string, anio: number): Promise<number> {
    const ref = this.firebase.db().ref(`${RUTA_CONSECUTIVO}/${safeKey(conjunto)}/${anio}`);
    const r = await ref.transaction((actual: any) => (Number(actual) || 0) + 1);
    return Number(r.snapshot.val()) || 1;
  }

  /**
   * Expide (o vuelve a entregar el vigente) y devuelve el PDF en base64.
   * Lanza 400 con los motivos si la unidad no cumple.
   */
  async expedir(
    usuario: string,
    opts: { por: string; rol: string; solicitadoPara?: string },
    hoy: Date = new Date(),
  ) {
    const d = await this.payments.datosPazYSalvo(usuario, hoy);
    if (!d) throw new NotFoundException('No encontramos esa unidad.');
    const eleg = evaluarElegibilidad({
      estadoCuenta: d.cuenta.estado,
      mesesMora: d.cuenta.mesesMora.length,
      pagosPorConfirmar: d.pagosPorConfirmar,
      acuerdos: d.acuerdos,
      cuotasExtra: d.cuotasExtra,
    });
    if (!eleg.elegible) {
      throw new BadRequestException({ message: eleg.motivos.map((m) => m.texto).join(' '), motivos: eleg.motivos });
    }
    const u = d.usuario;
    const conjunto = String(u.conjunto || '');
    const marca: any = (await this.avisos.marca(conjunto).catch(() => null)) || {};
    const solicitadoPara = String(opts.solicitadoPara || '').replace(/\s+/g, ' ').trim().slice(0, 40);

    let cert = await this.vigenteDe(u.usuario, hoy);
    // Otro propósito pedido explícitamente = certificado nuevo.
    if (cert && solicitadoPara && norm(cert.solicitadoPara) !== norm(solicitadoPara)) cert = null;
    if (!cert) {
      let codigo = nuevoCodigo();
      // Colisión (muy improbable): se intenta otro.
      for (let i = 0; i < 3; i++) {
        const existe = await this.firebase.db().ref(`${RUTA}/${codigo.replace('-', '')}`).get();
        if (!existe.exists()) break;
        codigo = nuevoCodigo();
      }
      const anio = hoy.getFullYear();
      const consecutivo = await this.siguienteConsecutivo(conjunto, anio);
      cert = {
        codigo,
        numero: numeroCertificado(anio, consecutivo),
        conjunto: marca.conjunto || conjunto,
        conjuntoKey: conjunto,
        usuario: u.usuario,
        nombre: String(u.nombre || u.usuario),
        unidad: String(u.parcela || ''),
        expedido: fechaISO(hoy),
        vence: venceEl(hoy, marca.vigenciaPazYSalvo),
        expedidoPor: opts.por,
        expedidoPorRol: opts.rol,
        solicitadoPara,
        creadoEn: new Date().toISOString(),
      };
      await this.firebase.db().ref(`${RUTA}/${codigo.replace('-', '')}`).set(cert);
    }

    const hasta = pagadoHasta(d.codigosPorAnio, d.actualIdx);
    const tieneExtra = d.cuotasExtra.length > 0;
    const documento = [u.docType ?? u.documentType, u.docNum ?? u.documentNumber].map((x) => String(x ?? '').trim()).filter(Boolean).join(' ');
    const qr = QRCode.create(this.urlVerificacion(cert.codigo), { errorCorrectionLevel: 'M' });
    const lado = qr.modules.size;
    const modulos: boolean[][] = Array.from({ length: lado }, (_, r) =>
      Array.from({ length: lado }, (_, c) => !!qr.modules.get(r, c)));

    const pdf = pdfPazYSalvo({
      conjunto: cert.conjunto,
      nit: marca.nit,
      direccion: marca.direccion,
      contacto: marca.contacto,
      logo: await this.logoPdf(marca.logoConjunto),
      color: marca.colorPrincipal,
      numero: cert.numero,
      codigo: cert.codigo,
      unidad: cert.unidad || u.usuario,
      propietario: cert.nombre,
      documento: documento || undefined,
      conceptos: [
        { concepto: 'Cuotas de administración', estado: hasta !== null ? `Pagadas hasta ${nombreMes(hasta).toLowerCase()}` : 'Al día' },
        { concepto: 'Cobros extra obligatorios', estado: tieneExtra ? 'Al día' : 'No aplica' },
        { concepto: 'Acuerdos de pago', estado: 'Sin acuerdos activos' },
        { concepto: 'Pagos por confirmar', estado: 'Ninguno' },
      ],
      expedido: cert.expedido,
      vence: cert.vence,
      solicitadoPara: cert.solicitadoPara,
      firmante: {
        nombre: marca.firmanteNombre || marca.adminNombre || 'Administración',
        cargo: marca.firmanteCargo || 'Administrador(a) y representante legal',
        documento: marca.firmanteDocumento,
      },
      // La firma solo vale si la hizo la persona que hoy firma.
      ...(marca.firma && marca.firmaNombre && marca.firmaNombre === marca.firmanteNombre
        ? {
          firma: await this.logoPdf(marca.firma, 600),
          firmaConstancia: `Firmado electrónicamente en GoPase por ${marca.firmaNombre} el ${fechaLarga(marca.firmaEn ? fechaISO(new Date(marca.firmaEn)) : '')}.`,
        }
        : {}),
      sello: await this.logoPdf(marca.sello, 240),
      qr: modulos,
      urlVerificacion: this.urlVerificacion(cert.codigo).replace(/^https?:\/\//, ''),
    });
    const slug = (v: string) => String(v || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return {
      success: true,
      codigo: cert.codigo,
      numero: cert.numero,
      expedido: cert.expedido,
      vence: cert.vence,
      fileName: `paz_y_salvo_${slug(cert.unidad || u.usuario)}_${cert.expedido}.pdf`,
      mimeType: 'application/pdf',
      base64: pdf.toString('base64'),
    };
  }

  /** Verificación pública: sin montos ni nombres completos. */
  async verificar(codigoRaw: string, hoy: Date = new Date()) {
    const codigo = codigoValido(codigoRaw);
    if (!codigo) return { success: true, valido: false, motivo: 'El código no tiene el formato correcto.' };
    const snap = await this.firebase.db().ref(`${RUTA}/${codigo.replace('-', '')}`).get();
    if (!snap.exists()) return this.verificarOtroDocumento(codigo);
    const c = snap.val() || {};
    const estado = estadoCertificado(c, hoy);
    return {
      success: true,
      tipo: 'paz_y_salvo',
      valido: estado === 'vigente',
      estado,
      codigo,
      numero: c.numero,
      conjunto: c.conjunto,
      unidad: c.unidad,
      propietario: nombreReservado(c.nombre),
      expedido: c.expedido,
      vence: c.vence,
    };
  }

  /** Otros documentos con código (acuerdos de pago). */
  private async verificarOtroDocumento(codigo: string) {
    const idx = (await this.firebase.db().ref(`mirror/documentosVerificables/${codigo.replace('-', '')}`).get()).val();
    if (!idx || idx.tipo !== 'acuerdo') return { success: true, valido: false, motivo: 'No existe un documento con ese código.' };
    const a = (await this.firebase.db().ref(`mirror/acuerdos/${String(idx.id).replace(/[.#$/\[\]]/g, '_')}`).get()).val();
    if (!a) return { success: true, valido: false, motivo: 'El acuerdo ya no existe.' };
    const u: any = (await this.firebase.db().ref(`mirror/usuarios/${String(a.usuario || '').replace(/[.#$/\[\]]/g, '_')}`).get()).val() || {};
    const estado = estadoDocumentoAcuerdo(a);
    return {
      success: true,
      tipo: 'acuerdo',
      valido: estado === 'activo' || estado === 'cumplido',
      estado,
      codigo,
      numero: a.numero || '',
      conjunto: a.conjunto || '',
      unidad: a.unidad || u.parcela || '',
      propietario: nombreReservado(u.nombre || a.usuario),
      expedido: String(a.createdAt || '').slice(0, 10),
      firmadoPropietario: a.firmaPropietario?.fecha ? fechaISO(new Date(a.firmaPropietario.fecha)) : '',
    };
  }

  /** Anula un certificado (la administración del conjunto). */
  async anular(codigoRaw: string, por: string) {
    const codigo = codigoValido(codigoRaw);
    if (!codigo) throw new BadRequestException('Código no válido.');
    const ref = this.firebase.db().ref(`${RUTA}/${codigo.replace('-', '')}`);
    const snap = await ref.get();
    if (!snap.exists()) throw new NotFoundException('No existe un paz y salvo con ese código.');
    await ref.update({ anulado: true, anuladoPor: por, anuladoEn: new Date().toISOString() });
    return { success: true, message: 'Paz y salvo anulado.' };
  }

  /** Conjunto del certificado (para validar permisos al anular). */
  async conjuntoDe(codigoRaw: string): Promise<string> {
    const codigo = codigoValido(codigoRaw);
    if (!codigo) return '';
    const snap = await this.firebase.db().ref(`${RUTA}/${codigo.replace('-', '')}`).get();
    return snap.exists() ? String(snap.val()?.conjuntoKey || '') : '';
  }

  /** Certificados expedidos en un conjunto (más recientes primero). */
  async lista(conjunto: string, hoy: Date = new Date()) {
    return (await this.certificados())
      .filter((c) => norm(c?.conjuntoKey) === norm(conjunto))
      .sort((a, b) => String(b.creadoEn || '').localeCompare(String(a.creadoEn || '')))
      .slice(0, 200)
      .map((c) => ({ codigo: c.codigo, numero: c.numero, usuario: c.usuario, nombre: c.nombre, unidad: c.unidad, expedido: c.expedido, vence: c.vence, estado: estadoCertificado(c, hoy), expedidoPorRol: c.expedidoPorRol }));
  }
}
