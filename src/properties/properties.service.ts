import { listaMetodos, metodosPublicos } from '../cuota/cuota.rules';
import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { SheetsService } from '../sheets/sheets.service';
import { DIAS_GRACIA, cobroDeConjunto } from '../billing/subscription-dates';
import { contarUnidades } from '../plans/pricing';

/**
 * CRUD de propiedades (conjuntos) contra Firebase (RTDB mirror/conjuntos).
 * Los datos ya no viven en Sheets: incluidos los secretos.
 *
 * Estructura en RTDB:
 *   mirror/conjuntos/{id}                -> datos no sensibles + llaveBreB (visible)
 *                                           + config de notificaciones (adminUsuario, etc.)
 *   mirror/conjuntos/{id}/_secrets       -> { mercadoPagoKey, geminiKey } (NO se exponen al cliente)
 *
 * - GET /properties (listPublic): datos no sensibles + llaveBreB + flags
 *   hasMercadoPago/hasBreB/hasGemini. Nunca las claves.
 * - OCR (Gemini) y Mercado Pago leen las claves con getSecretsByConjunto (RTDB).
 * - La edición de configuración (superAdmin) escribe todo vía updateConfig.
 *
 * La migración inicial de secretos desde Sheets se hace una sola vez con
 * migrateSecretsFromSheets().
 */
export interface PropertyPublic {
  id: string;
  nombre: string;
  direccion?: string;
  tipo?: string;
  /** Número de unidades (apartamentos/casas) declaradas. 0 si no se ha registrado. */
  unidades: number;
  /** Unidades distintas que ocupan sus propietarios. Se cobra con el mayor de los dos. */
  unidadesReales: number;
  descripcion?: string;
  cuotaMonto?: string;
  moneda?: string;
  driveFolderId?: string;
  metodosRecaudo?: any[];
  llaveBreB?: string; // visible por diseño (para transferir)
  hasMercadoPago: boolean;
  hasBreB: boolean;
  hasGemini: boolean;
  // --- Suscripción (no sensible). Vacíos en conjuntos anteriores al autoregistro. ---
  /** 'pendiente' | 'prueba' | 'activo' | 'suspendido'. */
  estado: string;
  planId: string;
  /** 'mensual' | 'anual' (el ciclo que eligió al registrarse). */
  ciclo: string;
  trial: boolean;
  trialHasta: string;
  pagadoHasta: string;
  /** Día en que le toca pagar (último día cubierto + 1), YYYY-MM-DD. '' si aún no hay fechas. */
  fechaPago: string;
  /** Último día con acceso (fechaPago + días de gracia). Después se corta. */
  vencimiento: string;
  /**
   * Días que se le dejan al conjunto para pagar su SUSCRIPCIÓN a GoPase después de
   * la fecha de pago. No es `diasGraciaPropietario` (gracia de la cuota de los propietarios).
   */
  diasGraciaSuscripcion: number;
  bloqueado: boolean;
  creadoEn: string;
}

export interface PropertySecrets {
  id: string;
  nombre: string;
  mercadoPagoKey: string;
  geminiKey: string;
  llaveBreB: string;
  cuotaMonto: string;
  driveFolderId: string;
}

const MIRROR_CONJUNTOS = 'mirror/conjuntos';

// Campos no sensibles del conjunto (registro normal).
// diasGraciaPropietario: días (desde el 1° del mes actual) en los que el
// propietario que pagó los 2 meses anteriores sigue "al día" aunque no haya
// pagado el mes en curso (default 10, tope 180).
const BASIC_FIELDS = [
  'nombre', 'direccion', 'tipo', 'descripcion', 'cuotaMonto', 'moneda', 'driveFolderId',
  'llaveBreB', 'adminUsuario', 'adminNombre', 'adminWhatsapp', 'notifActivo',
  'diasGraciaPropietario',
] as const;

@Injectable()
export class PropertiesService {
  private readonly logger = new Logger(PropertiesService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly sheets: SheetsService,
  ) {}

  private safeKey(raw: unknown): string {
    return String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  /**
   * Lista pública de propiedades desde RTDB. Deriva los flags de la presencia de
   * las claves en el subnodo _secrets, pero NUNCA expone las claves.
   */
  async listPublic(): Promise<PropertyPublic[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    const mirror = (await this.firebase.liveVal<Record<string, any>>(MIRROR_CONJUNTOS)) || {};
    // Propietarios agrupados por conjunto (una pasada) para contar sus unidades reales.
    const porConjunto = new Map<string, any[]>();
    try {
      const usuarios = await this.firebase.liveValues<any>('mirror/usuarios');
      for (const u of usuarios) {
        const k = String(u?.conjunto ?? '').trim().toLowerCase();
        if (!k) continue;
        const lista = porConjunto.get(k);
        if (lista) lista.push(u);
        else porConjunto.set(k, [u]);
      }
    } catch (e: any) {
      this.logger.warn(`[properties] no se pudieron contar unidades reales: ${e?.message}`);
    }

    return Object.values(mirror).map((c: any) => {
      const secrets = c._secrets || {};
      return {
        id: String(c.id ?? ''),
        nombre: c.nombre ?? '',
        direccion: c.direccion ?? '',
        tipo: c.tipo ?? '',
        unidades: Number(c.unidades) || 0,
        unidadesReales: contarUnidades(porConjunto.get(String(c.nombre ?? '').trim().toLowerCase()) || []),
        descripcion: c.descripcion ?? '',
        cuotaMonto: c.cuotaMonto ?? '',
        moneda: c.moneda ?? 'COP',
        driveFolderId: c.driveFolderId ?? '',
        llaveBreB: c.llaveBreB ?? '',
        // Métodos de recaudo activos (Bre-B y cuentas): los propietarios los ven al pagar.
        metodosRecaudo: metodosPublicos(listaMetodos(c)),
        hasMercadoPago: !!secrets.mercadoPagoKey,
        hasBreB: !!c.llaveBreB,
        hasGemini: !!secrets.geminiKey,
        estado: String(c.estado ?? ''),
        planId: String(c.planId ?? ''),
        ciclo: String(c.ciclo ?? ''),
        trial: c.trial === true,
        trialHasta: String(c.trialHasta ?? ''),
        pagadoHasta: String(c.pagadoHasta ?? ''),
        // Mismo cálculo que usa el bloqueo (billing/subscription-dates).
        fechaPago: cobroDeConjunto(c)?.fechaPago ?? '',
        vencimiento: cobroDeConjunto(c)?.vencimiento ?? '',
        diasGraciaSuscripcion: DIAS_GRACIA,
        bloqueado: c.bloqueado === true,
        creadoEn: String(c.creadoEn ?? ''),
      };
    });
  }

  /** Busca el nodo del conjunto por id o nombre. Devuelve {key, value} o null. */
  private async findConjunto(conjunto: string): Promise<{ key: string; value: any } | null> {
    // Caché en vivo (listener RTDB): solo lectura del objeto devuelto.
    const all = (await this.firebase.liveVal<Record<string, any>>(MIRROR_CONJUNTOS)) || {};
    const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
    const target = norm(conjunto);
    for (const key of Object.keys(all)) {
      const v = all[key];
      if (norm(v.id) === target || norm(v.nombre) === target) return { key, value: v };
    }
    return null;
  }

  /**
   * Resuelve las claves sensibles de un conjunto (por id o nombre) desde RTDB.
   * Uso interno del backend (OCR, Mercado Pago). Nunca se expone al cliente.
   */
  async getSecretsByConjunto(conjunto: string): Promise<PropertySecrets | null> {
    const raw = String(conjunto || '').trim();
    if (!raw || !this.firebase.isEnabled()) return null;
    try {
      const found = await this.findConjunto(raw);
      if (!found) return null;
      const c = found.value;
      const s = c._secrets || {};
      return {
        id: String(c.id ?? ''),
        nombre: c.nombre ?? '',
        mercadoPagoKey: String(s.mercadoPagoKey ?? ''),
        geminiKey: String(s.geminiKey ?? ''),
        llaveBreB: String(c.llaveBreB ?? ''),
        cuotaMonto: String(c.cuotaMonto ?? ''),
        driveFolderId: String(c.driveFolderId ?? ''),
      };
    } catch (e: any) {
      this.logger.warn(`getSecretsByConjunto(${raw}) falló: ${e?.message}`);
      return null;
    }
  }

  /**
   * Días de gracia que el conjunto le da a sus PROPIETARIOS para pagar la cuota
   * mes en curso, contados desde el 1° del mes actual (si ya pagó los 2 meses
   * anteriores). Configurable por el admin; default 10. Acepta conjunto por id o
   * nombre. Se acota a 0..180.
   */
  /** ¿El admin dejó que portería vea si los residentes están al día? */
  async porteriaVeEstado(conjunto: string): Promise<boolean> {
    try {
      if (!this.firebase.isEnabled() || !String(conjunto || '').trim()) return false;
      const found = await this.findConjunto(conjunto);
      return found?.value?.porteriaVeEstado === true;
    } catch {
      return false;
    }
  }

  async getDiasGraciaPropietario(conjunto: string, fallback = 10): Promise<number> {
    try {
      if (!this.firebase.isEnabled() || !String(conjunto || '').trim()) return fallback;
      const found = await this.findConjunto(conjunto);
      const raw = found?.value?.diasGraciaPropietario;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return fallback;
      // Días de gracia CORRIDOS. Tope defensivo: 0..180 (hasta 6 meses).
      return Math.min(180, Math.round(n));
    } catch {
      return fallback;
    }
  }

  /**
   * Configura los días de gracia (corridos) de la cuota de los propietarios para
   * un conjunto (por id o nombre). Lo usa el ADMIN desde su pantalla de recaudo.
   * Acota el valor a 0..180.
   */
  async setDiasGraciaPropietario(
    conjunto: string,
    dias: number,
  ): Promise<{ success: boolean; message?: string; diasGraciaPropietario?: number }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    if (!String(conjunto || '').trim()) return { success: false, message: 'Conjunto requerido.' };
    const n = Number(dias);
    if (!Number.isFinite(n) || n < 0) return { success: false, message: 'Los días de gracia deben ser 0 o más.' };
    const value = Math.min(180, Math.round(n));
    const found = await this.findConjunto(conjunto);
    if (!found) return { success: false, message: 'El conjunto no existe.' };
    try {
      await this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${found.key}`).update({
        diasGraciaPropietario: value,
        _fbWrite: true,
      });
      return { success: true, diasGraciaPropietario: value };
    } catch (err: any) {
      this.logger.error(`[properties] setDiasGraciaPropietario ${conjunto} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo guardar.' };
    }
  }

  // Campos que el ADMIN del conjunto puede ver/editar desde su Configuración.
  // NO incluye claves sensibles (mercadoPagoKey/geminiKey/driveFolderId/plan) ni
  // el nombre (clave de relación; es de solo lectura).
  private readonly ADMIN_FIELDS = [
    'descripcion', 'direccion', 'pais', 'departamento', 'ciudad',
    'cuotaMonto', 'moneda', 'llaveBreB',
    'adminUsuario', 'adminNombre', 'adminWhatsapp', 'notifActivo',
    // Portería ve si cada residente está al día (nunca montos). Apagado por defecto.
    'porteriaVeEstado',
    // La administración aprueba a los inquilinos antes de darles acceso. Apagado = solo se le avisa.
    'inquilinosAprobacion',
  ] as const;
  private readonly ADMIN_SI_NO: readonly string[] = ['porteriaVeEstado', 'inquilinosAprobacion'];

  /**
   * Config del conjunto para el ADMIN (por nombre o id). Solo campos no
   * sensibles + el nombre (solo lectura). Nunca expone claves.
   */
  async getAdminConfig(conjunto: string): Promise<any | null> {
    if (!this.firebase.isEnabled()) return null;
    if (!String(conjunto || '').trim()) return null;
    const found = await this.findConjunto(conjunto);
    if (!found) return null;
    const c = found.value || {};
    const out: Record<string, any> = { id: String(c.id ?? ''), nombre: c.nombre ?? '' };
    this.ADMIN_FIELDS.forEach((f) => { out[f] = c[f] ?? (f === 'moneda' ? 'COP' : this.ADMIN_SI_NO.includes(f) ? false : ''); });
    return out;
  }

  /**
   * Guarda SOLO los campos permitidos al admin (whitelist). No toca el nombre
   * ni las claves/_secrets. Acepta conjunto por nombre o id.
   */
  async updateAdminConfig(conjunto: string, dto: any): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    if (!String(conjunto || '').trim()) return { success: false, message: 'Conjunto requerido.' };
    const found = await this.findConjunto(conjunto);
    if (!found) return { success: false, message: 'El conjunto no existe.' };
    try {
      const patch: Record<string, any> = { _fbWrite: true };
      this.ADMIN_FIELDS.forEach((f) => {
        if (dto[f] !== undefined) patch[f] = this.ADMIN_SI_NO.includes(f) ? dto[f] === true || dto[f] === 'true' : dto[f];
      });
      // Las versiones viejas de la app enviaban la ciudad como dirección: no borra la real.
      const txt = (v: unknown) => String(v ?? '').trim().toLowerCase();
      if (txt(found.value?.direccion) && txt(patch.direccion) && txt(patch.direccion) === txt(found.value?.ciudad)) delete patch.direccion;
      // Con métodos de recaudo configurados, la llave la administra el módulo de cuota.
      if (found.value?.metodosRecaudo && Object.keys(found.value.metodosRecaudo).length) delete patch.llaveBreB;
      await this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${found.key}`).update(patch);
      return { success: true, message: 'Configuración del conjunto actualizada.' };
    } catch (err: any) {
      this.logger.error(`[properties] updateAdminConfig ${conjunto} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo actualizar.' };
    }
  }

  /**
   * Configuración COMPLETA de un conjunto para la pantalla de edición
   * (superAdmin). Incluye las claves sensibles. Este endpoint es administrativo.
   */
  async getConfig(id: string): Promise<any | null> {
    if (!this.firebase.isEnabled()) return null;
    const key = this.safeKey(id);
    const snap = await this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${key}`).get();
    if (!snap.exists()) return null;
    const c = snap.val();
    const s = c._secrets || {};
    const { _secrets, _fbWrite, ...rest } = c;
    return {
      ...rest,
      mercadoPagoKey: s.mercadoPagoKey ?? '',
      geminiKey: s.geminiKey ?? '',
    };
  }

  /** Crea una propiedad (datos no sensibles) en mirror/conjuntos. */
  async create(dto: any): Promise<{ success: boolean; message?: string; id?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const id = String(dto.id || Date.now().toString());
    const key = this.safeKey(id);
    const record: Record<string, any> = { id, _fbWrite: true };
    BASIC_FIELDS.forEach((f) => {
      record[f] = dto[f] ?? (f === 'moneda' ? 'COP' : '');
    });
    try {
      await this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${key}`).set(record);
      return { success: true, id, message: 'Propiedad creada.' };
    } catch (err: any) {
      this.logger.error(`[properties] create falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo crear la propiedad.' };
    }
  }

  /** Edita datos no sensibles de una propiedad en mirror/conjuntos. */
  async update(id: string, dto: any): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    const ref = this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${key}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'La propiedad no existe.' };

    const patch: Record<string, any> = { _fbWrite: true };
    ['nombre', 'direccion', 'tipo', 'descripcion', 'cuotaMonto', 'moneda', 'driveFolderId'].forEach((f) => {
      if (dto[f] !== undefined) patch[f] = dto[f];
    });
    try {
      await ref.update(patch);
      return { success: true, message: 'Propiedad actualizada.' };
    } catch (err: any) {
      this.logger.error(`[properties] update ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo actualizar la propiedad.' };
    }
  }

  /**
   * Edita la CONFIGURACIÓN COMPLETA del conjunto (superAdmin): datos no sensibles
   * + llaveBreB + config de notificaciones en el registro, y mercadoPagoKey /
   * geminiKey en el subnodo _secrets. Todo en RTDB (ya no Sheets).
   */
  async updateConfig(id: string, dto: any): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    const ref = this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${key}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'La propiedad no existe.' };

    try {
      const patch: Record<string, any> = { _fbWrite: true };
      BASIC_FIELDS.forEach((f) => {
        if (dto[f] !== undefined) patch[f] = dto[f];
      });
      const actual = snap.val() || {};
      if (actual.metodosRecaudo && Object.keys(actual.metodosRecaudo).length) delete patch.llaveBreB;

      // Secretos: solo se tocan si vienen en el DTO (permite no reenviarlos).
      const prevSecrets = snap.val()._secrets || {};
      const secrets: Record<string, any> = { ...prevSecrets };
      if (dto.mercadoPagoKey !== undefined) secrets.mercadoPagoKey = String(dto.mercadoPagoKey);
      if (dto.geminiKey !== undefined) secrets.geminiKey = String(dto.geminiKey);
      patch._secrets = secrets;

      await ref.update(patch);
      return { success: true, message: 'Configuración actualizada.' };
    } catch (err: any) {
      this.logger.error(`[properties] updateConfig ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo actualizar la configuración.' };
    }
  }

  /** Elimina una propiedad de mirror/conjuntos. */
  async remove(id: string): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(id);
    if (!key) return { success: false, message: 'ID requerido.' };
    try {
      await this.firebase.db().ref(`${MIRROR_CONJUNTOS}/${key}`).remove();
      return { success: true, message: 'Propiedad eliminada.' };
    } catch (err: any) {
      this.logger.error(`[properties] delete ${key} falló: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo eliminar la propiedad.' };
    }
  }

  /**
   * Migración one-time: lee los secretos y la config de notificaciones desde la
   * hoja 'propiedades' de Sheets y los escribe en RTDB (registro + _secrets).
   * Idempotente: se puede ejecutar varias veces. Solo escribe lo que encuentra.
   *
   * Mapeo Sheets: dato_1=id, dato_6=mercadoPagoKey, dato_9=llaveBreB,
   * dato_10=geminiKey, dato_12=adminUsuario, dato_13=adminNombre,
   * dato_14=adminWhatsapp, dato_15=notifActivo.
   */
  async migrateSecretsFromSheets(): Promise<{ success: boolean; migrated: number; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, migrated: 0, message: 'Servicio no disponible.' };
    try {
      const rows = await this.sheets.read('propiedades');
      const db = this.firebase.db();
      let migrated = 0;
      for (const r of rows) {
        const id = String((r as any).dato_1 ?? '').trim();
        if (!id) continue;
        const key = this.safeKey(id);
        const ref = db.ref(`${MIRROR_CONJUNTOS}/${key}`);
        const snap = await ref.get();
        if (!snap.exists()) continue; // solo conjuntos ya espejados
        const patch: Record<string, any> = {
          llaveBreB: (r as any).dato_9 ?? '',
          adminUsuario: (r as any).dato_12 ?? '',
          adminNombre: (r as any).dato_13 ?? '',
          adminWhatsapp: (r as any).dato_14 ?? '',
          notifActivo: (r as any).dato_15 ?? 'true',
          _secrets: {
            mercadoPagoKey: String((r as any).dato_6 ?? ''),
            geminiKey: String((r as any).dato_10 ?? ''),
          },
        };
        await ref.update(patch);
        migrated++;
      }
      this.logger.log(`[properties] migrateSecretsFromSheets: ${migrated} conjuntos migrados.`);
      return { success: true, migrated };
    } catch (e: any) {
      this.logger.error(`migrateSecretsFromSheets falló: ${e?.message}`);
      return { success: false, migrated: 0, message: e?.message };
    }
  }
}
