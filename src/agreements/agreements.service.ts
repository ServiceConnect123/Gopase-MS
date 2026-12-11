import { Injectable, Logger, Optional } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { AvisosService } from '../avisos/avisos.service';
import { nuevoCodigo } from '../paz-y-salvo/paz-y-salvo.rules';
import { ConfigService } from '@nestjs/config';
import { MAX_CLAUSULAS_ADICIONALES, clausulas, limpiarTexto, numeroAcuerdo } from './acuerdo-documento.rules';
import { pdfAcuerdo } from './acuerdo-pdf';
import { imagenDeDataUrl, modulosQr } from '../payments/pdf/imagen-pdf';
import { frontendUrl } from '../common/app-env';

/**
 * CRUD de acuerdos de pago contra Firebase (RTDB mirror/acuerdos).
 *
 * Modelo extendido (refinanciamiento con cuotas + amortización + condonación
 * condicional + soporte de firma). Conserva los campos del modelo plano
 * original (id, usuario, tipo, descripcion, monto, fechaInicio, fechaFin,
 * estado, aplicaA, createdBy, createdAt) para no romper el sync heredado.
 *
 * Antes la respuesta de `create` incluía las suscripciones push (endpoint y
 * llaves) de los usuarios afectados para que el navegador las enviara por
 * /api/send-push. Eso exponía credenciales de otros usuarios al cliente y el
 * push no estaba conectado a ninguna pantalla: se eliminó.
 */
const MIRROR_ACUERDOS = 'mirror/acuerdos';
/** Índice de códigos verificables (acuerdos): {CODIGO} -> { tipo, id }. */
export const MIRROR_VERIFICABLES = 'mirror/documentosVerificables';

@Injectable()
export class AgreementsService {
  private readonly logger = new Logger(AgreementsService.name);

  constructor(
    private readonly firebase: FirebaseService,
    @Optional() private readonly avisos?: AvisosService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async getById(id: string): Promise<any | null> {
    const snap = await this.firebase.db().ref(`${MIRROR_ACUERDOS}/${this.safeKey(id)}`).get();
    return snap.exists() ? snap.val() : null;
  }

  /** PDF del acuerdo (base64). Los acuerdos antiguos sin número salen igual, sin consecutivo. */
  async pdf(id: string) {
    const a = await this.getById(id);
    if (!a) return { success: false, message: 'El acuerdo no existe.' };
    const conjunto = String(a.conjunto || '');
    let marca: any = {};
    try { marca = (this.avisos && conjunto ? await this.avisos.marca(conjunto) : null) || {}; } catch { marca = {}; }
    const u: any = (await this.firebase.db().ref(`mirror/usuarios/${this.safeKey(a.usuario)}`).get()).val() || {};
    const documento = [u.docType ?? u.documentType, u.docNum ?? u.documentNumber].map((x: any) => String(x ?? '').trim()).filter(Boolean).join(' ');
    let codigo = String(a.codigo || '');
    if (!codigo) {
      // Acuerdo anterior a los documentos: se le asigna un código para poder verificarlo.
      codigo = nuevoCodigo();
      await this.firebase.db().ref(`${MIRROR_ACUERDOS}/${this.safeKey(id)}`).update({ codigo });
      await this.firebase.db().ref(`${MIRROR_VERIFICABLES}/${codigo.replace('-', '')}`).set({ tipo: 'acuerdo', id });
    }
    const url = `${frontendUrl(this.config?.get<string>('FRONTEND_URL'))}/verificar/${codigo}`;
    // Acuerdos anteriores a los documentos: la firma vigente de la administración.
    const firmaMarcaVigente = !!marca.firma && !!marca.firmaNombre && marca.firmaNombre === marca.firmanteNombre;
    const fa = a.firmaAdministracion || (firmaMarcaVigente
      ? { nombre: marca.firmanteNombre, cargo: marca.firmanteCargo, documento: marca.firmanteDocumento, imagen: marca.firma, fecha: marca.firmaEn }
      : {});
    const fp = a.firmaPropietario || null;
    const cuotas = (Array.isArray(a.cuotas) ? a.cuotas : []).map((c: any, i: number) => ({
      n: Number(c?.n) || i + 1, fechaVencimiento: String(c?.fechaVencimiento || ''), monto: Number(c?.monto) || 0,
    }));
    const meses = (Array.isArray(a.mesesCubiertos) ? a.mesesCubiertos : []).map((m: any) => `${m?.mes} ${m?.anio}`.trim()).filter(Boolean);
    const buf = pdfAcuerdo({
      conjunto: marca.conjunto || conjunto,
      nit: marca.nit,
      direccion: marca.direccion,
      logo: await imagenDeDataUrl(marca.logoConjunto),
      color: marca.colorPrincipal,
      numero: String(a.numero || ''),
      codigo,
      unidad: String(a.unidad || u.parcela || ''),
      propietario: String(u.nombre || a.usuario || ''),
      usuario: String(a.usuario || ''),
      documento: documento || undefined,
      montoTotal: Number(a.montoTotal ?? a.monto) || 0,
      abono: Number(a.abonoInicialMonto) || 0,
      cuotas,
      diasGracia: Number(a.diasGracia ?? 5),
      meses,
      condonacion: a.condonacionMora ? Number(a.condonacionMonto) || 0 : 0,
      clausulas: clausulas(String(a.textoClausulas || ''), { diasGracia: Number(a.diasGracia ?? 5) }),
      adicionales: String(a.clausulasAdicionales || ''),
      admin: {
        nombre: String(fa.nombre || marca.firmanteNombre || 'Administración'),
        cargo: String(fa.cargo || marca.firmanteCargo || 'Administrador(a)'),
        documento: String(fa.documento || ''),
        firma: fa.imagen ? await imagenDeDataUrl(fa.imagen, 600) : null,
        fecha: String(fa.fecha || ''),
      },
      propietarioFirma: fp?.fecha ? { firma: await imagenDeDataUrl(fp.imagen, 600), fecha: String(fp.fecha) } : null,
      aceptacion: fp?.fecha
        ? null
        : String(a.firmaUrl || '').trim()
          ? { medio: 'papel' }
          : a.requiereFirma !== true && ['aceptado', 'en_revision'].includes(String(a.abonoInicialEstado || ''))
            ? { medio: 'app', fecha: String(a.fechaAceptacion || '') }
            : null,
      qr: modulosQr(url),
      urlVerificacion: url.replace(/^https?:\/\//, ''),
    });
    const slug = (v: string) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    return {
      success: true,
      fileName: `acuerdo_${slug(a.numero || id)}_${slug(a.unidad || a.usuario)}.pdf`,
      mimeType: 'application/pdf',
      base64: buf.toString('base64'),
    };
  }

  private safeKey(raw: unknown): string {
    return String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  /**
   * Construye el registro a persistir. Mezcla el modelo plano original con los
   * campos extendidos (cuotas/amortización). Los numéricos se normalizan para
   * que el frontend siempre reciba el tipo esperado.
   */
  private buildRecord(dto: any): Record<string, any> {
    const montoTotal = dto.montoTotal ?? dto.monto ?? 0;
    const abonoInicialMonto = dto.abonoInicialMonto ?? 0;
    const saldoPendiente =
      dto.saldoPendiente ?? Math.max(0, Number(montoTotal) - Number(abonoInicialMonto));
    return {
      id: String(dto.id),
      conjunto: String(dto.conjunto ?? ''),
      usuario: String(dto.usuario ?? ''),
      unidad: String(dto.unidad ?? ''),
      tipo: dto.tipo ?? 'refinanciamiento',
      descripcion: dto.descripcion ?? '',
      // --- compatibilidad con el modelo plano anterior ---
      monto: String(montoTotal ?? '0'),
      fechaInicio: dto.fechaInicio ?? dto.fechaPrimerCuota ?? '',
      fechaFin: dto.fechaFin ?? '',
      estado: dto.estado ?? 'activo',
      aplicaA: String(dto.aplicaA ?? dto.usuario ?? 'todos'),
      // --- modelo extendido: cuotas + amortización + condonación ---
      montoTotal: Number(montoTotal ?? 0),
      abonoInicialPct: Number(dto.abonoInicialPct ?? 0),
      abonoInicialMonto: Number(abonoInicialMonto ?? 0),
      abonoInicialEstado: dto.abonoInicialEstado ?? 'pendiente',
      saldoPendiente: Number(saldoPendiente ?? 0),
      numCuotas: Number(dto.numCuotas ?? 0),
      frecuenciaCuotas: dto.frecuenciaCuotas ?? 'mensual',
      montoCuota: Number(dto.montoCuota ?? 0),
      fechaPrimerCuota: dto.fechaPrimerCuota ?? '',
      condonacionMora: !!dto.condonacionMora,
      condonacionMonto: Number(dto.condonacionMonto ?? 0),
      condonacionCondicionada: dto.condonacionCondicionada !== false,
      diasGracia: Number(dto.diasGracia ?? 5),
      cuotas: Array.isArray(dto.cuotas) ? dto.cuotas : [],
      // Meses adeudados que el acuerdo deja al día al acogerse: [{ mes, anio, monto }].
      mesesCubiertos: Array.isArray(dto.mesesCubiertos) ? dto.mesesCubiertos : [],
      firmaUrl: dto.firmaUrl ?? '',
      fechaAprobacion: dto.fechaAprobacion ?? '',
      createdBy: String(dto.createdBy ?? ''),
      createdAt: dto.createdAt ?? new Date().toISOString(),
      fechaModificacion: dto.fechaModificacion ?? new Date().toISOString(),
      ultimoUsuario: String(dto.ultimoUsuario ?? dto.createdBy ?? ''),
      _fbWrite: true,
    };
  }

  /**
   * Parte «documento» de un acuerdo nuevo: número consecutivo, código de
   * verificación, copia del texto de las cláusulas vigente, cláusulas
   * adicionales y la firma de la administración en ese momento. Si el admin
   * adjuntó la foto de un acuerdo firmado en papel, no se pide firma en la app.
   */
  private async documento(dto: any): Promise<Record<string, any>> {
    const conjunto = String(dto.conjunto ?? '');
    const anio = new Date().getFullYear();
    let consecutivo = 0;
    try {
      const r = await this.firebase.db().ref(`mirror/acuerdoConsecutivo/${this.safeKey(conjunto || 'sin_conjunto')}/${anio}`)
        .transaction((v: any) => (Number(v) || 0) + 1);
      consecutivo = Number(r.snapshot.val()) || 0;
    } catch (e: any) {
      this.logger.warn(`[agreements] consecutivo: ${e?.message}`);
    }
    let marca: any = null;
    try {
      marca = this.avisos && conjunto ? await this.avisos.marca(conjunto) : null;
    } catch {
      marca = null;
    }
    const firmaVigente = !!marca?.firma && !!marca?.firmaNombre && marca.firmaNombre === marca.firmanteNombre;
    return {
      numero: consecutivo ? numeroAcuerdo(anio, consecutivo) : '',
      codigo: nuevoCodigo(),
      textoClausulas: String(marca?.textoAcuerdo || ''),
      clausulasAdicionales: limpiarTexto(dto.clausulasAdicionales, MAX_CLAUSULAS_ADICIONALES),
      requiereFirma: !String(dto.firmaUrl || '').trim(),
      firmaAdministracion: {
        nombre: String(marca?.firmanteNombre || marca?.adminNombre || ''),
        cargo: String(marca?.firmanteCargo || ''),
        documento: String(marca?.firmanteDocumento || ''),
        imagen: firmaVigente ? String(marca.firma) : '',
        fecha: firmaVigente ? String(marca.firmaEn || '') : '',
      },
    };
  }

  /** Lista de acuerdos. Filtra por conjunto y/o usuario. */
  async list(filters: { usuario?: string; conjunto?: string }): Promise<any[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    const snap = await this.firebase.db().ref(MIRROR_ACUERDOS).get();
    if (!snap.exists()) return [];
    let acuerdos = Object.values(snap.val() || {}) as any[];
    const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
    if (filters.conjunto) {
      const c = norm(filters.conjunto);
      acuerdos = acuerdos.filter((a) => norm(a.conjunto) === c);
    }
    if (filters.usuario) {
      const u = norm(filters.usuario);
      acuerdos = acuerdos.filter(
        (a) => norm(a.aplicaA) === 'todos' || norm(a.aplicaA) === u || norm(a.usuario) === u,
      );
    }
    // Campos nombrados + alias posicionales dato_n (compat parsing por posición).
    return acuerdos.map((a) => {
      const { _fbWrite, ...rest } = a;
      return {
        ...rest,
        dato_1: rest.id ?? '',
        dato_2: rest.usuario ?? '',
        dato_3: rest.tipo ?? '',
        dato_4: rest.descripcion ?? '',
        dato_5: rest.monto ?? '',
        dato_6: rest.fechaInicio ?? '',
        dato_7: rest.fechaFin ?? '',
        dato_8: rest.estado ?? '',
        dato_9: rest.aplicaA ?? '',
        dato_10: rest.createdBy ?? '',
        dato_11: rest.createdAt ?? '',
      };
    });
  }

  async create(dto: any): Promise<{ success: boolean; message?: string; id?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const id = String(dto.id || `agr_${Date.now()}`);
    try {
      const registro = { ...this.buildRecord({ ...dto, id }), ...(await this.documento(dto)) };
      await this.firebase.db().ref(`${MIRROR_ACUERDOS}/${this.safeKey(id)}`).set(registro);
      if (registro.codigo) {
        await this.firebase.db().ref(`${MIRROR_VERIFICABLES}/${String(registro.codigo).replace('-', '')}`).set({ tipo: 'acuerdo', id });
      }
      return { success: true, id, message: 'Acuerdo creado.' };
    } catch (err: any) {
      this.logger.error(`[agreements] create falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo crear el acuerdo.' };
    }
  }

  async update(id: string, dto: any): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    const ref = this.firebase.db().ref(`${MIRROR_ACUERDOS}/${key}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El acuerdo no existe.' };
    try {
      const patch: Record<string, any> = { _fbWrite: true };
      [
        'usuario', 'unidad', 'tipo', 'descripcion', 'monto', 'montoTotal',
        'abonoInicialPct', 'abonoInicialMonto', 'abonoInicialEstado', 'saldoPendiente',
        'numCuotas', 'frecuenciaCuotas', 'montoCuota', 'fechaPrimerCuota', 'fechaInicio',
        'fechaFin', 'estado', 'aplicaA', 'condonacionMora', 'condonacionMonto',
        'condonacionCondicionada', 'diasGracia', 'cuotas', 'firmaUrl', 'fechaAprobacion',
        'conjunto', 'mesesCubiertos',
      ].forEach((f) => {
        if (dto[f] !== undefined) patch[f] = dto[f];
      });
      // Las cláusulas adicionales se pueden cambiar solo antes de que el propietario firme.
      if (dto.clausulasAdicionales !== undefined) {
        if (snap.val()?.firmaPropietario?.fecha) return { success: false, message: 'El propietario ya firmó: las cláusulas no se pueden cambiar.' };
        patch.clausulasAdicionales = limpiarTexto(dto.clausulasAdicionales, MAX_CLAUSULAS_ADICIONALES);
      }
      patch.fechaModificacion = new Date().toISOString();
      patch.ultimoUsuario = String(dto.ultimoUsuario ?? dto.createdBy ?? '');
      await ref.update(patch);
      return { success: true, message: 'Acuerdo actualizado.' };
    } catch (err: any) {
      this.logger.error(`[agreements] update ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo actualizar el acuerdo.' };
    }
  }

  async remove(id: string): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    try {
      await this.firebase.db().ref(`${MIRROR_ACUERDOS}/${key}`).remove();
      return { success: true, message: 'Acuerdo eliminado.' };
    } catch (err: any) {
      this.logger.error(`[agreements] delete ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo eliminar el acuerdo.' };
    }
  }
}
