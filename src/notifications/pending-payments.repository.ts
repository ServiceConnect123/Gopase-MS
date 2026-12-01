import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from '../firebase/firebase.service';

export interface ConjuntoConfig {
  nombre: string;
  adminNombre: string;
  adminWhatsapp: string;
  activo: boolean;
  rutaAprobacion: string;
}

export interface PendingPayment {
  id: string;
  usuario: string;
  /** Nombre y unidad del propietario (para el aviso). */
  nombre: string;
  unidad: string;
  concepto: string;
  valor: string;
  fecha: string;
  estado: string;
  /** ISO de creación del registro; vacío en pagos antiguos. */
  createdAt: string;
}

/** Nodo RTDB de pagos ya avisados: wsp_avisos_pagos/<conjunto>/<pagoId> = ISO. */
const AVISADOS_ROOT = 'wsp_avisos_pagos';

/** Nodo RTDB del control diario: wsp_envios/<YYYY-MM-DD>/<conjunto> = {...}. */
const ENVIOS_ROOT = 'wsp_envios';

/**
 * Acceso a datos para el aviso diario de "pagos pendientes por aprobar".
 *
 * Lee de Firebase RTDB (mirror/*) usando la caché en vivo de FirebaseService.
 * Antes leía de Google Sheets, pero los pagos ya se crean y aprueban en RTDB y
 * nada actualiza la hoja: los pagos nuevos nunca se avisaban y los antiguos que
 * quedaron "Pendiente" en la hoja se podían avisar a diario aunque ya
 * estuvieran aprobados.
 *
 * Campos usados:
 *  - mirror/conjuntos: nombre, adminNombre, adminWhatsapp, notifActivo
 *  - mirror/usuarios:  usuario, conjunto
 *  - mirror/pagos:     id, usuario, concepto, valor, fecha, estado
 *
 * Las claves de conjunto de los mapas devueltos van en minúsculas.
 */
@Injectable()
export class PendingPaymentsRepository {
  private readonly logger = new Logger(PendingPaymentsRepository.name);
  private readonly pendingStatus: string;

  constructor(
    private readonly firebase: FirebaseService,
    private readonly config: ConfigService,
  ) {
    this.pendingStatus = this.config.get<string>('PENDING_STATUS', 'Pendiente').toLowerCase();
  }

  private str(v: any): string {
    return v == null ? '' : v.toString().trim();
  }

  private safeKey(raw: string): string {
    return String(raw ?? '').trim().toLowerCase().replace(/[.#$/\[\]]/g, '_') || '_';
  }

  /** Conjuntos con admin de WhatsApp configurado y notificaciones activas. */
  async getConjuntos(): Promise<ConjuntoConfig[]> {
    const rows = await this.firebase.liveValues<any>('mirror/conjuntos');
    const defaultPath = this.config.get<string>('APP_APPROVAL_PATH', '/app/payments');
    return rows
      .map((r) => {
        // notifActivo: si viene vacío, se asume activo.
        const notifRaw = this.str(r?.notifActivo).toLowerCase();
        const activo = notifRaw === '' || ['true', '1', 'si', 'sí', 'activo'].includes(notifRaw);
        return {
          nombre: this.str(r?.nombre),
          adminNombre: this.str(r?.adminNombre),
          adminWhatsapp: this.str(r?.adminWhatsapp),
          activo,
          rutaAprobacion: defaultPath,
        };
      })
      .filter((c) => c.nombre && c.adminWhatsapp && c.activo);
  }

  /** Pagos pendientes agrupados por conjunto (clave en minúsculas). */
  async getPendingByConjunto(): Promise<Map<string, PendingPayment[]>> {
    const [pagos, usuarios] = await Promise.all([
      this.firebase.liveValues<any>('mirror/pagos'),
      this.firebase.liveValues<any>('mirror/usuarios'),
    ]);
    const conjuntoDe = new Map<string, string>();
    const datosDe = new Map<string, { nombre: string; unidad: string }>();
    for (const u of usuarios) {
      const usuario = this.str(u?.usuario).toLowerCase();
      const conjunto = this.str(u?.conjunto).toLowerCase();
      if (usuario && conjunto) conjuntoDe.set(usuario, conjunto);
      if (usuario) datosDe.set(usuario, { nombre: this.str(u?.nombre), unidad: this.str(u?.parcela) });
    }

    const grouped = new Map<string, PendingPayment[]>();
    for (const p of pagos) {
      if (this.str(p?.estado).toLowerCase() !== this.pendingStatus) continue;
      const usuario = this.str(p?.usuario);
      const conjunto = conjuntoDe.get(usuario.toLowerCase());
      if (!conjunto) {
        this.logger.debug(`Pago ${p?.id} de usuario '${usuario}' sin conjunto asociado. Se omite.`);
        continue;
      }
      const arr = grouped.get(conjunto) || [];
      const d = datosDe.get(usuario.toLowerCase());
      arr.push({
        id: this.str(p?.id),
        usuario,
        nombre: d?.nombre || usuario,
        unidad: d?.unidad || '',
        concepto: this.str(p?.concepto),
        valor: this.str(p?.valor),
        fecha: this.str(p?.fecha),
        estado: this.str(p?.estado),
        createdAt: this.str(p?.createdAt),
      });
      grouped.set(conjunto, arr);
    }
    return grouped;
  }

  /** Ids de pagos ya avisados al admin del conjunto. */
  async getAvisados(conjunto: string): Promise<Set<string>> {
    const snap = await this.firebase.db().ref(`${AVISADOS_ROOT}/${this.safeKey(conjunto)}`).get();
    return new Set(Object.keys(snap.exists() ? snap.val() || {} : {}).map((k) => k));
  }

  /** Marca pagos como avisados (una sola vez por pago). */
  async marcarAvisados(conjunto: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const at = new Date().toISOString();
    const patch: Record<string, string> = {};
    for (const id of ids) patch[this.idKey(id)] = at;
    await this.firebase.db().ref(`${AVISADOS_ROOT}/${this.safeKey(conjunto)}`).update(patch);
  }

  /** Id de pago como clave RTDB (sin . # $ / [ ]). */
  idKey(id: string): string {
    return String(id ?? '').replace(/[.#$/\[\]]/g, '_') || '_';
  }

  /** Conjuntos (en minúsculas) ya notificados en `fecha` (YYYY-MM-DD). */
  async getEnviosDelDia(fecha: string): Promise<Set<string>> {
    const snap = await this.firebase.db().ref(`${ENVIOS_ROOT}/${fecha}`).get();
    const set = new Set<string>();
    if (snap.exists()) {
      for (const v of Object.values<any>(snap.val() || {})) {
        if (v?.conjunto) set.add(String(v.conjunto).toLowerCase());
      }
    }
    return set;
  }

  /** Registra que el conjunto fue notificado hoy (un aviso por conjunto y día). */
  async registrarEnvio(conjunto: string, fecha: string, cantidad: number): Promise<void> {
    await this.firebase
      .db()
      .ref(`${ENVIOS_ROOT}/${fecha}/${this.safeKey(conjunto)}`)
      .set({ conjunto: conjunto.toLowerCase(), cantidad, at: new Date().toISOString() });
  }
}
