// ==========================================
// billing · ePayco Smart Checkout (pasarela)
// ==========================================
// Integra ePayco para que los administradores de conjunto paguen su suscripción
// a GoPase mediante PSE o tarjeta (débito/crédito).
//
// Flujo:
//   1. Frontend llama POST /billing/epayco/session con {conjunto, ciclo, planId}.
//   2. Este servicio hace login en Apify (PUBLIC_KEY + PRIVATE_KEY en Basic) y
//      crea la sesión de Smart Checkout v2. Devuelve { sessionId, token }.
//   3. El frontend carga checkout-v2.js y llama checkout.open() con el sessionId.
//      ePayco muestra el modal con PSE, tarjetas, etc.
//   4. Al completar el pago, ePayco llama POST /billing/epayco/webhook (URL de
//      confirmación que se pasa al crear la sesión).
//   5. El webhook verifica la transacción, crea la factura en RTDB y la confirma
//      automáticamente (extiende la suscripción del conjunto).
//
// Variables de entorno requeridas:
//   EPAYCO_PUBLIC_KEY   — llave pública del comercio (del dashboard de ePayco).
//   EPAYCO_PRIVATE_KEY  — llave privada del comercio.
//   EPAYCO_TEST         — 'true' en QA/pruebas, 'false' en producción.
//   EPAYCO_WEBHOOK_BASE — URL base del backend (p. ej. https://api.gopase.com).
//                         Se usa para construir la URL de confirmación del webhook.
import { Injectable, Logger } from '@nestjs/common';
import { BillingService } from './billing.service';
import { PlansService } from '../plans/plans.service';
import { montoPorCiclo } from '../plans/pricing';
import { AppConfigService } from './app-config.service';
import { FirebaseService } from '../firebase/firebase.service';
import { firmaWebhookValida, refKey, transaccionCorresponde } from './epayco-rules';
import { estadoPasarela, EstadoPasarela } from './pasarela-estado.rules';

/** Última notificación de ePayco recibida (para la consola). */
const ULTIMO_WEBHOOK_RTDB = 'consola/epayco/ultimoWebhook';

/** Referencias de ePayco ya usadas (global): una referencia activa UNA factura. */
const REFS_USADAS = 'mirror/billing_epayco_refs';

const APIFY_BASE = 'https://apify.epayco.co';

@Injectable()
export class EpaycoService {
  private readonly logger = new Logger(EpaycoService.name);

  constructor(
    private readonly billing: BillingService,
    private readonly plans: PlansService,
    private readonly appConfig: AppConfigService,
    private readonly firebase: FirebaseService,
  ) {}

  // ---------------------------------------------------------------------------
  // Config — ahora proviene de RTDB (AppConfigService), con env vars como fallback
  // ---------------------------------------------------------------------------

  async isTest(): Promise<boolean> {
    return (await this.appConfig.getEpaycoConfig()).test;
  }

  async isConfigured(): Promise<boolean> {
    const cfg = await this.appConfig.getEpaycoConfig();
    return !!(cfg.publicKey && cfg.privateKey);
  }

  // ---------------------------------------------------------------------------
  // Apify: login → token
  // ---------------------------------------------------------------------------

  private async getApifyToken(): Promise<string> {
    const cfg = await this.appConfig.getEpaycoConfig();
    const credentials = Buffer.from(`${cfg.publicKey}:${cfg.privateKey}`).toString('base64');
    const res = await fetch(`${APIFY_BASE}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${credentials}`,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`ePayco login falló (${res.status}): ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const token = data?.token || data?.data?.token;
    if (!token) throw new Error('ePayco login: no se recibió token.');
    return String(token);
  }

  // ---------------------------------------------------------------------------
  // Crear sesión de Smart Checkout v2
  // ---------------------------------------------------------------------------

  /**
   * Crea una sesión de pago en ePayco y devuelve el sessionId para el frontend.
   * `ciclo` define si paga mensual (1 mes) o anual (12 meses con 10% desc).
   */
  async createSession(opts: {
    conjunto: string;
    planId: string;
    ciclo: 'mensual' | 'anual';
    adminEmail?: string;
    adminNombre?: string;
    adminTelefono?: string;
  }): Promise<{ success: boolean; sessionId?: string; token?: string; monto?: number; test?: boolean; facturaId?: string; message?: string }> {
    if (!(await this.isConfigured())) {
      return { success: false, message: 'ePayco no está configurado. El superAdmin debe ingresar las llaves en Configuración → Facturación.' };
    }
    const cfg = await this.appConfig.getEpaycoConfig();

    // Precio del plan PARA ESTE CONJUNTO (según su número de unidades). Solo se
    // aceptan planes base o especiales del mismo conjunto.
    const precio = await this.plans
      .precioDeConjunto(opts.conjunto, opts.planId)
      .catch(() => ({ plan: null as any, precioMensual: 0, aLaMedida: false }));
    const plan = precio.plan;
    if (!plan) {
      return { success: false, message: `Plan '${opts.planId}' no encontrado.` };
    }
    if (precio.aLaMedida) {
      return {
        success: false,
        message: 'Tu conjunto supera las unidades de los planes publicados: su precio es a la medida. Escríbenos para activar tu plan.',
      };
    }
    const precioMensual = precio.precioMensual;
    if (!precioMensual) {
      return { success: false, message: 'El plan no tiene precio configurado.' };
    }
    const monto = montoPorCiclo(precioMensual, opts.ciclo, plan.descuentoAnual ?? 0.1);

    // Concepto legible para la pantalla de pago del usuario.
    const descripcion = `GoPase ${plan.nombre} — ${opts.ciclo === 'anual' ? 'pago anual' : 'pago mensual'} — ${opts.conjunto}`;
    const ahora = new Date();
    const periodo = `${ahora.getFullYear()}-${String(ahora.getMonth() + 1).padStart(2, '0')}`;
    // factura_id único que cruza el webhook con la factura en RTDB.
    const facturaId = `epayco_${opts.conjunto.replace(/\s+/g, '_').toLowerCase()}_${Date.now()}`;

    try {
      const apifyToken = await this.getApifyToken();

      const sessionPayload: Record<string, any> = {
        checkout_version: '2',
        name: `GoPase - ${plan.nombre}`,
        currency: plan.moneda || 'COP',
        amount: monto,
        description: descripcion,
        lang: 'ES',
        country: 'CO',
        invoice: facturaId,
        test: cfg.test,
        // URL de confirmación (webhook): si no hay webhookBase, ePayco lo omite.
        ...(cfg.webhookBase
          ? { confirmation: `${cfg.webhookBase}/billing/epayco/webhook` }
          : {}),
        // Extras para cruzar con la factura al recibir el webhook.
        extras: {
          extra1: opts.conjunto,
          extra2: opts.planId,
          extra3: opts.ciclo,
          extra4: facturaId,
          extra5: periodo,
        },
      };

      // Datos de facturación opcionales (mejoran la experiencia y el fraud scoring).
      if (opts.adminEmail || opts.adminNombre || opts.adminTelefono) {
        sessionPayload.billing = {
          ...(opts.adminEmail ? { email: opts.adminEmail } : {}),
          ...(opts.adminNombre ? { name: opts.adminNombre } : {}),
          ...(opts.adminTelefono ? { mobilePhone: opts.adminTelefono, callingCode: '+57' } : {}),
        };
      }

      const sessionRes = await fetch(`${APIFY_BASE}/payment/session/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apifyToken}`,
        },
        body: JSON.stringify(sessionPayload),
      });

      if (!sessionRes.ok) {
        const body = await sessionRes.text().catch(() => '');
        throw new Error(`ePayco session/create falló (${sessionRes.status}): ${body.slice(0, 200)}`);
      }

      const sessionData = await sessionRes.json();
      const sessionId = sessionData?.data?.sessionId;
      const sessionToken = sessionData?.data?.token;
      if (!sessionId) {
        throw new Error(`ePayco session/create no devolvió sessionId: ${JSON.stringify(sessionData).slice(0, 300)}`);
      }

      this.logger.log(`[epayco] sesión creada ${sessionId} para ${opts.conjunto} (${opts.planId}/${opts.ciclo}), monto=${monto}`);
      return { success: true, sessionId, token: sessionToken, monto, test: cfg.test, facturaId };
    } catch (err: any) {
      this.logger.error(`[epayco] createSession: ${err?.message}`);
      return { success: false, message: err?.message || 'No se pudo crear la sesión de pago.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Confirmación desde el frontend (camino principal)
  // ---------------------------------------------------------------------------

  /**
   * El frontend llama esto justo cuando `onResponse` reporta pago aceptado.
   * No depende del webhook (que puede no llegar en modo prueba o si falta la URL).
   * Idempotente: si ya existe una factura con ese `facturaId`, no la duplica.
   */
  async confirmFromFrontend(opts: {
    refPayco: string;
    conjunto: string;
    planId: string;
    ciclo?: string;
    facturaId?: string;
    monto?: number;
    periodo?: string;
  }): Promise<{ success: boolean; message?: string }> {
    const { refPayco, conjunto, planId } = opts;

    // Verificar con la API pública de ePayco (evita confirmaciones falsas).
    // En modo prueba, la verificación puede devolver 'pendiente' — se acepta
    // igualmente porque el onResponse ya viene firmado por el SDK de ePayco.
    const verified = await this.verifyTransaction(refPayco);
    const cfg = await this.appConfig.getEpaycoConfig();

    // En producción exigimos verificación. En modo prueba lo dejamos pasar
    // (la API de validación a veces tarda en actualizar el estado en pruebas).
    const cicloNorm: 'mensual' | 'anual' = opts.ciclo === 'anual' ? 'anual' : 'mensual';
    if (!cfg.test) {
      // La referencia debe ser de ESTE conjunto y plan, por el monto del plan.
      const esperado = await this.montoEsperado(conjunto, planId, cicloNorm);
      const d = transaccionCorresponde(verified, { conjunto, planId, montoEsperado: esperado });
      if (!d.ok) {
        this.logger.warn(`[epayco] confirmFromFrontend: ref=${refPayco} rechazada (${d.motivo}).`);
        return { success: false, message: `El pago no pudo verificarse: ${d.motivo}` };
      }
      if (!(await this.reservarReferencia(refPayco, conjunto))) {
        this.logger.warn(`[epayco] confirmFromFrontend: ref=${refPayco} ya usada por otro conjunto.`);
        return { success: false, message: 'Esa referencia de pago ya se usó en otro conjunto.' };
      }
    }

    const ahora = new Date();
    const id = opts.facturaId || `epayco_${conjunto.replace(/\s+/g, '_').toLowerCase()}_${Date.now()}`;
    const periodoStr = opts.periodo || `${ahora.getFullYear()}-${String(ahora.getMonth() + 1).padStart(2, '0')}`;
    // En producción manda el monto que ePayco confirmó, no el que envía el cliente.
    const montoFinal = cfg.test ? opts.monto || verified.monto : verified.monto;

    try {
      // Idempotencia: si la factura ya existe y está confirmada, no duplicar.
      const existing = await this.billing.list(conjunto).catch(() => [] as any[]);
      const yaConfirmada = Array.isArray(existing) && existing.some(
        (f: any) => (f.id === id || String(f.concepto || '').includes(refPayco)) && f.estado === 'confirmada',
      );
      if (yaConfirmada) {
        this.logger.log(`[epayco] confirmFromFrontend: factura ${id} ya confirmada, se omite duplicado.`);
        return { success: true, message: 'El pago ya estaba registrado.' };
      }

      const created = await this.billing.create({
        id,
        conjunto,
        monto: montoFinal,
        montoObjetivo: montoFinal,
        montoPagado: montoFinal,
        planIdSolicitado: planId,
        ciclo: cicloNorm,
        moneda: 'COP',
        periodo: periodoStr,
        concepto: `Pago electrónico ePayco (${refPayco})`,
        comprobanteUrl: '',
        creadoPor: conjunto,
        creadoPorNombre: conjunto,
        estado: 'pendiente',
      });

      if (!created.success) {
        this.logger.error(`[epayco] confirmFromFrontend: no se pudo crear factura (${conjunto}): ${created.message}`);
        return { success: false, message: created.message };
      }

      const reviewed = await this.billing.review(id, {
        estado: 'confirmada',
        revisadoPor: 'epayco_checkout',
        nota: `Referencia ePayco: ${refPayco}${cfg.test ? ' [modo prueba]' : ''}`,
      });

      this.logger.log(`[epayco] confirmFromFrontend OK: ${conjunto}/${planId}/${cicloNorm} ref=${refPayco}`);
      return { success: true, message: reviewed.message };
    } catch (err: any) {
      this.logger.error(`[epayco] confirmFromFrontend (ref=${refPayco}): ${err?.message}`);
      return { success: false, message: err?.message || 'Error interno al registrar el pago.' };
    }
  }

  // ---------------------------------------------------------------------------
  // Webhook de confirmación (ePayco → backend)  — respaldo
  // ---------------------------------------------------------------------------

  /**
   * Recibe la notificación POST de ePayco. Valida la firma SHA256 (si hay customerId+pKey)
   * y procesa solo transacciones Aceptadas.
   * x_response llega con mayúscula inicial: "Aceptada" | "Rechazada" | "Pendiente" | "Fallida".
   */
  async handleWebhook(body: Record<string, any>): Promise<{ success: boolean; message?: string }> {
    let r: { success: boolean; message?: string };
    try {
      r = await this.procesarWebhook(body);
    } catch (e: any) {
      r = { success: false, message: e?.message };
    }
    // Para la consola: cuándo llegó la última notificación y cómo terminó.
    if (this.firebase.isEnabled()) {
      this.firebase.db().ref(ULTIMO_WEBHOOK_RTDB)
        .set({ ts: Date.now(), resultado: !r.success ? 'rechazado' : /ignorada/i.test(String(r.message || '')) ? 'ignorado' : 'ok' })
        .catch(() => undefined);
    }
    return r;
  }

  /** Estado de la pasarela para la consola del superadmin (sin llaves). */
  async estadoPasarela(): Promise<EstadoPasarela & { configurada: boolean; test: boolean }> {
    const [facturas, ultimo, cfg] = await Promise.all([
      this.billing.list().catch(() => [] as any[]),
      this.firebase.isEnabled()
        ? this.firebase.db().ref(ULTIMO_WEBHOOK_RTDB).get().then((x) => x.val()).catch(() => null)
        : Promise.resolve(null),
      this.appConfig.getEpaycoConfig(),
    ]);
    return {
      ...estadoPasarela(facturas, ultimo),
      configurada: !!(cfg.publicKey && cfg.privateKey),
      test: cfg.test,
    };
  }

  /**
   * Prueba las llaves contra ePayco (inicia sesión en su API; no cobra nada).
   * Devuelve el motivo en palabras simples si falla.
   */
  async probarConexion(): Promise<{ ok: boolean; motivo?: string }> {
    if (!(await this.isConfigured())) return { ok: false, motivo: 'Faltan la llave pública o la privada.' };
    try {
      await this.getApifyToken();
      return { ok: true };
    } catch (e: any) {
      const m = String(e?.message || '');
      this.logger.warn(`[epayco] Prueba de conexión falló: ${m.slice(0, 200)}`);
      if (/\((401|403)\)/.test(m)) return { ok: false, motivo: 'ePayco no aceptó las llaves. Revisa la pública y la privada.' };
      return { ok: false, motivo: 'No se pudo conectar con ePayco. Intenta de nuevo en un momento.' };
    }
  }

  private async procesarWebhook(body: Record<string, any>): Promise<{ success: boolean; message?: string }> {
    // Log completo para diagnóstico (sin la private key).
    this.logger.log(`[epayco] webhook body: ${JSON.stringify(body).slice(0, 600)}`);

    // ePayco usa tanto ref_payco como x_ref_payco según el método.
    const ref = String(body.x_ref_payco || body.ref_payco || '').trim();
    // x_response llega en español con mayúscula: "Aceptada", "Rechazada", etc.
    const response = String(body.x_response || body.x_transaction_state || '').trim();
    const conjunto = String(body.x_extra1 || '').trim();
    const planId = String(body.x_extra2 || '').trim();
    const ciclo = String(body.x_extra3 || '').trim() as 'mensual' | 'anual';
    const facturaId = String(body.x_extra4 || '').trim();
    const periodo = String(body.x_extra5 || '').trim();
    const monto = Number(body.x_amount || 0);

    if (!ref) {
      this.logger.warn('[epayco] webhook sin ref_payco.');
      return { success: false, message: 'Sin referencia de transacción.' };
    }

    // Firma SHA256 OBLIGATORIA fuera del modo prueba. Antes solo se validaba si
    // venía x_signature: omitiéndola se activaba cualquier plan.
    const cfg = await this.appConfig.getEpaycoConfig();
    const configurada = !!(cfg.customerId && cfg.pKey);
    const firmaRecibida = String(body.x_signature || '');
    const firmaValida =
      configurada && !!firmaRecibida &&
      this.validateSignature({
        customerId: cfg.customerId,
        pKey: cfg.pKey,
        xRefPayco: String(body.x_ref_payco || ''),
        xTransactionId: String(body.x_transaction_id || ''),
        xAmount: String(body.x_amount || ''),
        xCurrencyCode: String(body.x_currency_code || ''),
        xSignature: firmaRecibida,
      });
    const firma = firmaWebhookValida({ test: !!cfg.test, configurada, firmaRecibida, firmaValida });
    if (!firma.ok) {
      this.logger.warn(`[epayco] webhook rechazado ref=${ref}: ${firma.motivo}`);
      return { success: false, message: firma.motivo };
    }

    // Solo procesar transacciones aceptadas. ePayco envía "Aceptada" con mayúscula.
    const accepted = ['aceptada', 'accepted'].includes(response.toLowerCase());
    if (!accepted) {
      this.logger.log(`[epayco] webhook ignorado: estado '${response}' para ref=${ref}`);
      return { success: true, message: `Transacción ${response}, ignorada.` };
    }

    if (!conjunto || !planId) {
      this.logger.warn(`[epayco] webhook sin conjunto/planId en extras (ref=${ref}).`);
      // Intenta procesar igual si hay suficiente info en la referencia.
      return { success: false, message: 'Faltan datos del conjunto en el webhook (extras vacíos).' };
    }

    // Doble verificación contra la API de ePayco (además de la firma) y que la
    // referencia no se haya usado en otro conjunto.
    let montoVerificado = monto;
    if (!cfg.test) {
      const verified = await this.verifyTransaction(ref);
      const esperado = await this.montoEsperado(conjunto, planId, ciclo === 'anual' ? 'anual' : 'mensual');
      const d = transaccionCorresponde(verified, { conjunto, planId, montoEsperado: esperado });
      if (!d.ok) {
        this.logger.warn(`[epayco] webhook ref=${ref} rechazado: ${d.motivo}`);
        return { success: false, message: d.motivo };
      }
      if (!(await this.reservarReferencia(ref, conjunto))) {
        this.logger.warn(`[epayco] webhook ref=${ref} ya usada por otro conjunto.`);
        return { success: false, message: 'Referencia ya usada.' };
      }
      montoVerificado = verified.monto;
    }

    // Idempotencia: si ya fue confirmada por el frontend (confirm), no duplicar.
    try {
      const existing = await this.billing.list(conjunto).catch(() => [] as any[]);
      const yaConfirmada = Array.isArray(existing) && existing.some(
        (f: any) => (f.id === facturaId || String(f.concepto || '').includes(ref)) && f.estado === 'confirmada',
      );
      if (yaConfirmada) {
        this.logger.log(`[epayco] webhook: pago ${ref} ya confirmado (por frontend), omitido.`);
        return { success: true, message: 'Ya procesado.' };
      }

      const id = facturaId || `epayco_wh_${Date.now()}`;
      const ahora = new Date();
      const periodoStr = periodo || `${ahora.getFullYear()}-${String(ahora.getMonth() + 1).padStart(2, '0')}`;
      const cicloNorm: 'mensual' | 'anual' = ciclo === 'anual' ? 'anual' : 'mensual';

      const created = await this.billing.create({
        id, conjunto,
        monto: montoVerificado || 0,
        montoObjetivo: montoVerificado || 0,
        montoPagado: montoVerificado || 0,
        planIdSolicitado: planId,
        ciclo: cicloNorm, moneda: 'COP', periodo: periodoStr,
        concepto: `Pago electrónico ePayco webhook (${ref})`,
        comprobanteUrl: '', creadoPor: conjunto, creadoPorNombre: conjunto, estado: 'pendiente',
      });

      if (!created.success) return { success: false, message: created.message };

      const reviewed = await this.billing.review(id, {
        estado: 'confirmada',
        revisadoPor: 'epayco_webhook',
        nota: `Referencia ePayco: ${ref}${cfg.test ? ' [modo prueba]' : ''}`,
      });

      this.logger.log(`[epayco] webhook OK: ${conjunto}/${planId}/${cicloNorm} ref=${ref}`);
      return { success: true, message: reviewed.message };
    } catch (err: any) {
      this.logger.error(`[epayco] handleWebhook (ref=${ref}): ${err?.message}`);
      return { success: false, message: err?.message };
    }
  }

  /** Valida la firma SHA256 del webhook según la fórmula oficial de ePayco. */
  private validateSignature(data: {
    customerId: string; pKey: string;
    xRefPayco: string; xTransactionId: string;
    xAmount: string; xCurrencyCode: string; xSignature: string;
  }): boolean {
    try {
      const crypto = require('crypto');
      const expected = crypto
        .createHash('sha256')
        .update(`${data.customerId}^${data.pKey}^${data.xRefPayco}^${data.xTransactionId}^${data.xAmount}^${data.xCurrencyCode}`)
        .digest('hex');
      return expected === data.xSignature;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Anti-fraude: monto esperado y referencias ya usadas
  // ---------------------------------------------------------------------------

  /** Monto que debería cobrarse para ese conjunto/plan/ciclo (0 si no se sabe). */
  private async montoEsperado(conjunto: string, planId: string, ciclo: string): Promise<number> {
    try {
      const precio = await this.plans.precioDeConjunto(conjunto, planId);
      if (!precio?.plan || precio.aLaMedida || !precio.precioMensual) return 0;
      return montoPorCiclo(precio.precioMensual, ciclo, precio.plan.descuentoAnual ?? 0.1);
    } catch {
      return 0;
    }
  }

  /**
   * Reserva la referencia para `conjunto` (transacción en RTDB). Devuelve false si
   * ya la usó OTRO conjunto: una referencia de pago no activa dos suscripciones.
   */
  private async reservarReferencia(ref: string, conjunto: string): Promise<boolean> {
    if (!this.firebase.isEnabled()) return true;
    const key = refKey(ref);
    if (!key) return false;
    const destino = String(conjunto || '').trim().toLowerCase();
    const res = await this.firebase
      .db()
      .ref(`${REFS_USADAS}/${key}`)
      .transaction((actual: any) => {
        if (actual && String(actual.conjunto || '').toLowerCase() !== destino) return undefined; // aborta
        return actual || { conjunto: destino, at: new Date().toISOString() };
      });
    return !!res.committed;
  }

  // ---------------------------------------------------------------------------
  // Verificar transacción (evita webhooks falsos)
  // ---------------------------------------------------------------------------

  /**
   * Consulta la API de ePayco para confirmar que la transacción `ref` realmente
   * fue aceptada. Usa GET https://secure.epayco.co/validation/v1/reference/{ref}.
   * No requiere autenticación: es un endpoint público de consulta.
   */
  async verifyTransaction(
    ref: string,
  ): Promise<{ accepted: boolean; monto: number; message: string; conjunto?: string; planId?: string }> {
    try {
      const res = await fetch(`https://secure.epayco.co/validation/v1/reference/${encodeURIComponent(ref)}`);
      if (!res.ok) {
        return { accepted: false, monto: 0, message: `HTTP ${res.status}` };
      }
      const data = await res.json();
      const status = String(data?.data?.x_response || data?.x_response || '').trim().toLowerCase();
      const monto = Number(data?.data?.x_amount || data?.x_amount || 0);
      const accepted = ['aceptada', 'accepted'].includes(status);
      const conjunto = String(data?.data?.x_extra1 ?? data?.x_extra1 ?? '').trim() || undefined;
      const planId = String(data?.data?.x_extra2 ?? data?.x_extra2 ?? '').trim() || undefined;
      return { accepted, monto, message: status || 'desconocido', conjunto, planId };
    } catch (err: any) {
      return { accepted: false, monto: 0, message: err?.message || 'Error al verificar.' };
    }
  }
}
