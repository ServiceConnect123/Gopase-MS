import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { appEnv } from '../common/app-env';
import {
  Comision, Prospecto, crearComision, crearDevolucion, diaCO, limpiar, partnerParaConjunto, porcentajeAplicable, safeKey,
} from './partners.rules';

export const P = {
  perfiles: 'partners/perfiles',
  prospectos: 'partners/prospectos',
  conjuntos: 'partners/conjuntos',
  comisiones: 'partners/comisiones',
  liquidaciones: 'partners/liquidaciones',
  kit: 'partners/kit',
  usos: 'partners/kitUsos',
  pedidos: 'partners/pedidos',
};

/** Conjunto a nombre de un partner (partners/conjuntos/{conjuntoId}). */
export interface ConjuntoPartner {
  conjuntoId: string;
  conjunto: string;
  partnerId: string;
  origen: 'enlace' | 'prospecto' | 'asignado';
  planEnlace: string;
  /** 'por_revisar' si administra el conjunto; 'aprobado' cuando el superAdmin lo acepta. */
  conflicto: '' | 'por_revisar' | 'aprobado';
  /** Por qué se revisa: administra el conjunto o puede ser de otro partner. */
  motivo?: '' | 'administra' | 'duplicado';
  desde: string;
}

/**
 * Núcleo de partners: a quién pertenece cada conjunto y qué comisión genera cada
 * factura. Solo depende de Firebase para que Billing y Onboarding lo usen sin
 * ciclos. Nada de aquí puede tumbar un cobro o un registro: los errores se
 * registran y el flujo principal sigue.
 */
@Injectable()
export class PartnersCoreService {
  private readonly logger = new Logger(PartnersCoreService.name);

  constructor(private readonly firebase: FirebaseService) {}

  async leer<T = any>(path: string): Promise<T | null> {
    const snap = await this.firebase.db().ref(path).get();
    return snap.exists() ? (snap.val() as T) : null;
  }

  async lista<T = any>(path: string): Promise<T[]> {
    return Object.values((await this.leer<Record<string, T>>(path)) || {}) as T[];
  }

  comisiones(): Promise<Comision[]> {
    return this.lista<Comision>(P.comisiones);
  }

  private async conjuntoPorNombre(nombre: string): Promise<{ id: string; nombre: string } | null> {
    const t = String(nombre ?? '').trim().toLowerCase();
    if (!t) return null;
    const all = (await this.leer<Record<string, any>>('mirror/conjuntos')) || {};
    for (const [k, v] of Object.entries(all)) {
      if (String(v?.nombre ?? '').trim().toLowerCase() === t || String(v?.id ?? '').trim().toLowerCase() === t) {
        return { id: k, nombre: String(v?.nombre ?? nombre) };
      }
    }
    return null;
  }

  // ---------------------------------------------------------- atribución

  /** Deja un conjunto recién registrado a nombre de su partner (si tiene). */
  async atribuirRegistro(d: {
    conjuntoId: string; nombre: string; ciudad?: string; direccion?: string; codigo?: string; email?: string; telefono?: string; planEnlace?: string;
  }): Promise<void> {
    try {
      if (!this.firebase.isEnabled()) return;
      const [partners, prospectos] = await Promise.all([this.lista<any>(P.perfiles), this.lista<Prospecto>(P.prospectos)]);
      const r = partnerParaConjunto({ ...d, partners, prospectos, ahora: new Date() });
      if (!r) return;
      const reg: ConjuntoPartner = {
        conjuntoId: d.conjuntoId,
        conjunto: d.nombre,
        partnerId: r.partner.id,
        origen: r.origen,
        planEnlace: limpiar(d.planEnlace, 20),
        conflicto: r.motivo ? 'por_revisar' : '',
        motivo: r.motivo,
        desde: new Date().toISOString(),
      };
      const cambios: Record<string, any> = { [`${P.conjuntos}/${safeKey(d.conjuntoId)}`]: reg };
      if (r.prospecto) cambios[`${P.prospectos}/${r.prospecto.id}/conjuntoId`] = d.conjuntoId;
      await this.firebase.db().ref().update(cambios);
    } catch (e: any) {
      this.logger.error(`[partners] atribuirRegistro ${d.nombre}: ${e?.message}`);
    }
  }

  // ---------------------------------------------------------- comisiones

  /**
   * Comisión de una factura confirmada. Idempotente: la clave es la factura, así
   * que el aviso repetido de ePayco no la duplica.
   */
  async registrarPorFactura(factura: any, nota = ''): Promise<void> {
    try {
      if (!this.firebase.isEnabled()) return;
      // Los pagos de prueba de ePayco no generan comisión en producción.
      if (/\[modo prueba\]/i.test(nota) && appEnv() === 'prod') return;
      const base = Number(factura?.montoPagado ?? factura?.monto) || 0;
      if (!(base > 0)) return;
      const conj = await this.conjuntoPorNombre(factura?.conjunto);
      if (!conj) return;
      const cp = await this.leer<ConjuntoPartner>(`${P.conjuntos}/${safeKey(conj.id)}`);
      if (!cp?.partnerId) return;
      const partner = await this.leer<any>(`${P.perfiles}/${safeKey(cp.partnerId)}`);
      if (!partner) return;
      const todas = await this.comisiones();
      const id = safeKey(factura.id);
      const previas = todas.filter((c) => c.partnerId === partner.id && c.conjuntoId === conj.id && c.id !== id);
      const comision = crearComision({
        facturaId: String(factura.id),
        partnerId: partner.id,
        conjuntoId: conj.id,
        conjunto: conj.nombre,
        base,
        ciclo: factura?.ciclo === 'anual' ? 'anual' : 'mensual',
        fecha: new Date(),
        porcentaje: porcentajeAplicable({ porcentaje: Number(partner.porcentaje) || 0, duracion: partner.duracion || 'siempre' }, previas),
        enRevision: cp.conflicto === 'por_revisar',
      });
      await this.firebase.db().ref(`${P.comisiones}/${id}`).transaction((actual: any) => {
        if (actual && !actual.anulada) return undefined; // ya existía
        return comision;
      });
    } catch (e: any) {
      this.logger.error(`[partners] registrarPorFactura ${factura?.id}: ${e?.message}`);
    }
  }

  /**
   * La factura dejó de estar confirmada (rechazada, devuelta o borrada): si la
   * comisión no se ha pagado se anula; si ya se pagó, se descuenta.
   */
  async revertirPorFactura(facturaId: string): Promise<void> {
    try {
      if (!this.firebase.isEnabled()) return;
      const id = safeKey(facturaId);
      const c = await this.leer<Comision>(`${P.comisiones}/${id}`);
      if (!c || c.anulada) return;
      if (!c.liquidacionId) {
        // Con ella se anulan sus devoluciones parciales pendientes.
        const hijas = (await this.comisiones()).filter((x) => x.facturaId === c.facturaId && !x.liquidacionId);
        const cambios: Record<string, any> = {};
        for (const h of hijas) cambios[`${P.comisiones}/${h.id}/anulada`] = true;
        await this.firebase.db().ref().update(cambios);
        return;
      }
      const falta = c.base - (await this.devueltoDe(c));
      if (falta > 0) await this.devolver(id, falta);
    } catch (e: any) {
      this.logger.error(`[partners] revertirPorFactura ${facturaId}: ${e?.message}`);
    }
  }

  private async devueltoDe(c: Comision): Promise<number> {
    return (await this.comisiones())
      .filter((x) => x.facturaId === c.facturaId && x.tipo === 'devolucion' && !x.anulada)
      .reduce((n, x) => n - x.base, 0);
  }

  /** Descuenta la comisión de lo que se le devolvió al conjunto. */
  async devolver(comisionId: string, monto: unknown): Promise<{ success: boolean; message?: string }> {
    const c = await this.leer<Comision>(`${P.comisiones}/${safeKey(comisionId)}`);
    if (!c) return { success: false, message: 'La comisión no existe.' };
    const r = crearDevolucion(c, await this.devueltoDe(c), monto, new Date());
    if (r.ok === false) return { success: false, message: r.message };
    // RTDB no acepta undefined.
    await this.firebase.db().ref(`${P.comisiones}/${r.comision.id}`).set(JSON.parse(JSON.stringify(r.comision)));
    return { success: true, message: `Se descontarán $${Math.abs(r.comision.valor).toLocaleString('es-CO')} en la liquidación de ${r.comision.mes}.` };
  }

  /** Hoy en Colombia (para pruebas y respuestas). */
  hoy(): string {
    return diaCO(new Date());
  }
}
