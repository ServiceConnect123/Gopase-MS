import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { PropertiesService } from '../properties/properties.service';
import { claveCache, generarConIA, guardarCache, hoyColombia, leerCache, parsearJsonIA, reducirImagen } from '../ai/gemini';
import { FacturaLeida, leerRespuestaFactura, normalizarCategoria, promptFactura } from './gastos.rules';

/**
 * CRUD de reportes contra Firebase (RTDB mirror/reportes).
 * Reemplaza getReportes/createData('reportes')/updateReport/deleteReport del
 * frontend (Sheets). Usado por reports.tsx, expenses.tsx y surveillance.tsx
 * (reportes generales, gastos/ingresos, turnos y rondas de vigilancia).
 *
 * Campos (alineados con mapReporte del SyncService):
 *   id, titulo, fecha, usuario (autor/username), descripcion, conjunto,
 *   tipo, ubicacion, estado
 */
const MIRROR_REPORTES = 'mirror/reportes';

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly properties: PropertiesService,
  ) {}

  private safeKey(raw: unknown): string {
    return String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  private buildRecord(dto: any): Record<string, any> {
    return {
      id: String(dto.id),
      titulo: dto.titulo ?? '',
      fecha: dto.fecha ?? '',
      usuario: String(dto.usuario ?? dto.autor ?? ''),
      descripcion: dto.descripcion ?? '',
      conjunto: dto.conjunto ?? '',
      tipo: dto.tipo ?? '',
      ubicacion: dto.ubicacion ?? '',
      estado: dto.estado ?? '',
      // Fondo (tipo de recaudo) del que sale el gasto / al que entra el ingreso.
      // Campo NOMBRADO aparte (dato_8 ya es el monto en gastos). Default: Administración.
      fondo: dto.fondo ?? 'Administración',
      // Gastos: categoría (reportes por categoría), proveedor y soporte (URL de
      // la factura en Drive). Vacíos en reportes viejos y en los que no son gastos.
      categoria: normalizarCategoria(dto.categoria),
      proveedor: String(dto.proveedor ?? '').trim().slice(0, 120),
      soporte: String(dto.soporte ?? '').trim(),
      // Traslados entre cajas (tipo "Traslado"): fondo = caja de origen,
      // fondoDestino = caja de destino. Préstamo: se debe devolver.
      ...(String(dto.tipo ?? '') === 'Traslado'
        ? {
            fondoDestino: String(dto.fondoDestino ?? '').trim(),
            prestamo: dto.prestamo === true,
            fechaDevolucion: String(dto.fechaDevolucion ?? '').trim(),
            devuelto: dto.devuelto === true,
            devueltoCon: String(dto.devueltoCon ?? '').trim(),
            devuelveA: String(dto.devuelveA ?? '').trim(),
            entreCuentas: dto.entreCuentas === true,
          }
        : {}),
      _fbWrite: true,
    };
  }

  /** Lista de reportes. Filtra por conjunto y/o usuario si se pasan. */
  async list(filters: { conjunto?: string; usuario?: string }): Promise<any[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    const snap = await this.firebase.db().ref(MIRROR_REPORTES).get();
    if (!snap.exists()) return [];
    let reportes = Object.values(snap.val() || {}) as any[];
    const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
    if (filters.conjunto) reportes = reportes.filter((r) => norm(r.conjunto) === norm(filters.conjunto));
    if (filters.usuario) reportes = reportes.filter((r) => norm(r.usuario) === norm(filters.usuario));
    return reportes.map((r) => {
      const { _fbWrite, ...rest } = r;
      // Además de los campos nombrados, exponemos los alias posicionales dato_n
      // que algunas pantallas (kpi, expenses, surveillance) aún consumen. Nota:
      // dato_8 es "ubicacion" en reportes normales pero es el MONTO en reportes
      // de tipo Gasto/Ingreso Extra; conservarlo posicional evita ambigüedad.
      return {
        ...rest,
        dato_1: rest.id ?? '',
        dato_2: rest.titulo ?? '',
        dato_3: rest.fecha ?? '',
        dato_4: rest.usuario ?? '',
        dato_5: rest.descripcion ?? '',
        dato_6: rest.conjunto ?? '',
        dato_7: rest.tipo ?? '',
        dato_8: rest.ubicacion ?? '',
        dato_9: rest.estado ?? '',
        dato_10: rest.fondo ?? 'Administración',
        fondo: rest.fondo ?? 'Administración',
        categoria: rest.categoria ?? '',
        proveedor: rest.proveedor ?? '',
        soporte: rest.soporte ?? '',
      };
    });
  }

  async create(dto: any): Promise<{ success: boolean; message?: string; id?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const id = String(dto.id || Date.now().toString());
    try {
      await this.firebase.db().ref(`${MIRROR_REPORTES}/${this.safeKey(id)}`).set(this.buildRecord({ ...dto, id }));
      return { success: true, id, message: 'Reporte creado.' };
    } catch (err: any) {
      this.logger.error(`[reports] create falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo crear el reporte.' };
    }
  }

  async update(id: string, dto: any): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    const ref = this.firebase.db().ref(`${MIRROR_REPORTES}/${key}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El reporte no existe.' };
    try {
      // Merge por campo presente (updateReport suele tocar solo el estado).
      const patch: Record<string, any> = { _fbWrite: true };
      ['titulo', 'fecha', 'usuario', 'descripcion', 'conjunto', 'tipo', 'ubicacion', 'estado', 'fondo', 'proveedor', 'soporte', 'devuelto', 'devueltoCon'].forEach((f) => {
        const v = dto[f] ?? (f === 'usuario' ? dto.autor : undefined);
        if (v !== undefined) patch[f] = v;
      });
      if (dto.categoria !== undefined) patch.categoria = normalizarCategoria(dto.categoria);
      await ref.update(patch);
      return { success: true, message: 'Reporte actualizado.' };
    } catch (err: any) {
      this.logger.error(`[reports] update ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo actualizar el reporte.' };
    }
  }

  /**
   * Lee una factura o recibo (foto o PDF) con IA y devuelve los datos para
   * prellenar el gasto: monto, proveedor, fecha, descripción y categoría. El
   * administrador los revisa antes de guardar. Usa GOPASE_GEMINI_KEY o la clave
   * de Gemini del conjunto; nunca se expone al cliente.
   */
  async leerFactura(input: { conjunto: string; fileBase64: string }): Promise<
    { success: true; datos: FacturaLeida } | { success: false; message: string; iaNoDisponible?: boolean }
  > {
    if (!input.fileBase64) return { success: false, message: 'Archivo vacío.' };
    const secrets = await this.properties.getSecretsByConjunto(input.conjunto || '').catch(() => null);
    const apiKey = String(process.env.GOPASE_GEMINI_KEY || '').trim() || String(secrets?.geminiKey || '').trim();
    if (!apiKey) return { success: false, message: 'El conjunto no tiene la IA configurada. Registra el gasto manual.' };
    const img = await reducirImagen(input.fileBase64);
    const k = claveCache('factura-gasto', img.data);
    const enCache = leerCache<FacturaLeida>(k);
    if (enCache) return { success: true, datos: enCache };
    const r = await generarConIA({
      apiKey,
      json: true,
      timeoutMs: 20000,
      deadlineMs: 30000,
      parts: [{ text: promptFactura(hoyColombia()) }, { inlineData: { mimeType: img.mimeType, data: img.data } }],
    });
    if (!r.ok) return { success: false, iaNoDisponible: true, message: r.message || 'No se pudo leer la factura. Llena los datos a mano.' };
    const datos = leerRespuestaFactura(parsearJsonIA<any>(r.text || ''));
    if (!datos) return { success: false, message: 'No se pudo leer la factura. Llena los datos a mano.' };
    if (!datos.esFactura) return { success: false, message: 'El archivo no parece una factura o recibo. Revisa la imagen o registra el gasto manual.' };
    guardarCache(k, datos);
    return { success: true, datos };
  }

  async remove(id: string): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    try {
      await this.firebase.db().ref(`${MIRROR_REPORTES}/${key}`).remove();
      return { success: true, message: 'Reporte eliminado.' };
    } catch (err: any) {
      this.logger.error(`[reports] delete ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo eliminar el reporte.' };
    }
  }
}
