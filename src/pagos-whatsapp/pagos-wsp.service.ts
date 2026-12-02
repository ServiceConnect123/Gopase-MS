import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { FirebaseService } from '../firebase/firebase.service';
import { PaymentsService } from '../payments/payments.service';
import { DriveService } from '../drive/drive.service';
import { PropertiesService } from '../properties/properties.service';
import { WhatsappService, MensajeEntrante, MensajeSinPago } from '../whatsapp/whatsapp.service';
import { debeInducir, mensajeInduccion } from './pagos-wsp.induccion';
import { conPropietario } from '../tenants/tenant-rules';
import { MESES, PagoWspParseado, normTelefono, parsearMensajeLibre, parsearMensajePago, parsearMeses } from './pagos-wsp.parser';
import { MENSAJE_MATCH, identificarPagador, nombreCorto } from './pagos-wsp.matcher';
import { filtroDestino } from './pagos-wsp.destino';

/**
 * Pagos por WhatsApp: el número vinculado del conjunto lee las fotos de
 * comprobantes (en el grupo configurado y/o en su chat), con #pago o con texto
 * libre ("Pago admon parcela 16B diciembre"), y crea el pago "Pendiente" (en
 * revisión) a nombre del propietario identificado. Nunca confirma un pago: el
 * admin lo valida en Pagos, como los de la app.
 *
 * Solo se procesan comprobantes cuyo DESTINO es la llave Bre-B o una cuenta de
 * recaudo del conjunto (lo verifica la IA). Fotos que no son comprobantes,
 * transferencias a otras cuentas o comprobantes que no se pueden verificar
 * (conjunto sin Gemini o sin llave/cuentas) se ignoran: en el grupo sin
 * responder; solo quedan en la bitácora.
 *
 * RTDB:
 *   config/pagos_wsp/{conjKey}       configuración del conjunto
 *   wsp_pagos/registros/{conjKey}/{id}  bitácora de mensajes procesados (y duplicados)
 */

export interface ConfigPagosWsp {
  /** Leer pagos del grupo configurado. */
  grupo: boolean;
  /** Leer pagos enviados al chat del número vinculado. */
  chat: boolean;
  grupoEnlace: string;
  grupoJid: string;
  grupoNombre: string;
  /** Fondo por defecto. */
  fondo: string;
  /**
   * Inducción: si alguien envía un comprobante (o escribe sobre un pago) sin
   * #pago, GoPase le escribe al privado explicando el formato.
   */
  induccion: boolean;
  actualizadoPor?: string;
  actualizadoEn?: string;
}

export const CONFIG_VACIA: ConfigPagosWsp = { grupo: false, chat: false, grupoEnlace: '', grupoJid: '', grupoNombre: '', fondo: 'Administración', induccion: false };

/** Lo que hay que hacer en WhatsApp tras procesar un mensaje. */
export interface Salida {
  estado: 'ignorado' | 'registrado' | 'rechazado' | 'duplicado';
  /** Respuesta privada al remitente. */
  respuesta?: string;
  /** Reacción al mensaje (en el grupo). */
  reaccion?: string;
  /** Aviso al titular cuando el pago lo envió otro número. */
  aviso?: { telefono: string; texto: string };
  ids?: string[];
}

type Periodo = { mes: string; anio: number };

/**
 * Decide qué meses paga el mensaje.
 *  - Con meses escritos: cada uno en el primer año en que está pendiente o disponible.
 *  - Sin meses: desde el primer mes pendiente; tantos meses como cubra el valor (valor / cuota).
 */
export function resolverPeriodos(
  pagables: { meses: Array<{ anio: number; mes: string; idx: number; estado: string }>; primeroPagable: { anio: number; mes: string } | null; cuota: number },
  parseado: PagoWspParseado,
  valor?: number,
): { ok: true; periodos: Periodo[] } | { ok: false; message: string } {
  const libre = (e: string) => e === 'pendiente' || e === 'disponible';
  if (parseado.meses.length) {
    const periodos: Periodo[] = [];
    for (const m of parseado.meses) {
      if (m.anio) {
        periodos.push({ mes: m.mes, anio: m.anio });
        continue;
      }
      const hit = pagables.meses.find((x) => x.mes === m.mes && libre(x.estado));
      if (!hit) return { ok: false, message: `${m.mes} ya está pagado o en revisión.` };
      periodos.push({ mes: m.mes, anio: hit.anio });
    }
    return { ok: true, periodos };
  }
  if (!pagables.primeroPagable) return { ok: false, message: 'Ya estás al día; no hay meses pendientes por pagar.' };
  const cantidad = valor && pagables.cuota > 0 ? Math.max(1, Math.round(valor / pagables.cuota)) : 1;
  const inicio = pagables.meses.findIndex((x) => x.anio === pagables.primeroPagable!.anio && x.mes === pagables.primeroPagable!.mes);
  const periodos: Periodo[] = [];
  for (let i = inicio; i >= 0 && i < pagables.meses.length && periodos.length < cantidad; i++) {
    const x = pagables.meses[i];
    if (libre(x.estado)) periodos.push({ mes: x.mes, anio: x.anio });
    else if (periodos.length) break; // los meses van seguidos
  }
  if (!periodos.length) return { ok: false, message: 'No encontré meses pendientes por pagar.' };
  return { ok: true, periodos };
}

/**
 * Firma con las redes de GoPase al final de la confirmación de pago. Solo en
 * chat privado (en el grupo del conjunto sería ruido para todos). Se puede
 * cambiar o apagar con la variable de entorno GOPASE_FIRMA_REDES ('' = sin firma).
 */
export const FIRMA_REDES =
  process.env.GOPASE_FIRMA_REDES !== undefined
    ? process.env.GOPASE_FIRMA_REDES.trim() ? `\n\n${process.env.GOPASE_FIRMA_REDES.trim()}` : ''
    : '\n\n📲 Síguenos en TikTok: @somosgopase';
const pesos = (n: number) => `$${Math.round(n).toLocaleString('es-CO')}`;
const listaMeses = (p: Periodo[]) =>
  p.length === 1 ? `${p[0].mes.toLowerCase()} ${p[0].anio}` : `${p[0].mes.toLowerCase()} a ${p[p.length - 1].mes.toLowerCase()} ${p[p.length - 1].anio}`;

@Injectable()
export class PagosWspService implements OnModuleInit {
  private readonly logger = new Logger(PagosWspService.name);
  /** Cola por conjunto: los mensajes se procesan de a uno (evita duplicados en carrera). */
  private colas = new Map<string, Promise<unknown>>();
  /** Último #pago recibido por remitente (conj|jid): si llega, no se envía la inducción. */
  private ultimoPago = new Map<string, number>();
  /** Inducciones en espera (conj|jid), para no programar dos veces. */
  private induccionesEnEspera = new Set<string>();
  /** Espera antes de la inducción, por si el #pago llega enseguida (respuesta a la foto). */
  private static readonly INDUCCION_ESPERA_MS = Math.max(15_000, Number(process.env.WSP_INDUCCION_ESPERA_MS) || 2 * 60_000);
  /** Máximo una inducción por persona en este periodo. */
  private static readonly INDUCCION_PERIODO_MS = Math.max(60 * 60_000, Number(process.env.WSP_INDUCCION_PERIODO_MS) || 24 * 3600_000);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly payments: PaymentsService,
    private readonly drive: DriveService,
    private readonly properties: PropertiesService,
    private readonly whatsapp: WhatsappService,
  ) {}

  async onModuleInit() {
    this.whatsapp.alRecibirMensaje((m) => this.atender(m));
    this.whatsapp.alRecibirSinPago((m) => this.programarInduccion(m));
    try {
      await this.aplicarConfiguraciones();
    } catch (e: any) {
      this.logger.warn(`No se pudo cargar la configuración de pagos por WhatsApp: ${e?.message}`);
    }
  }

  // ------------------------------------------------------------ configuración
  private claveConj(conjunto: string) {
    return String(conjunto || '').trim().toLowerCase().replace(/[.#$/\[\]]/g, '_') || 'sin_conjunto';
  }

  async getConfig(conjunto: string): Promise<ConfigPagosWsp> {
    if (!this.firebase.isEnabled()) return { ...CONFIG_VACIA };
    const v = await this.firebase.liveVal<any>(`config/pagos_wsp/${this.claveConj(conjunto)}`);
    return { ...CONFIG_VACIA, ...(v || {}) };
  }

  /** Grupos del WhatsApp del conjunto, marcando el configurado. */
  async gruposDelConjunto(conjunto: string) {
    const r = await this.whatsapp.gruposDelNumero(conjunto);
    if (!r.ok) return r;
    const actual = (await this.getConfig(conjunto)).grupoJid;
    return { ok: true as const, grupos: r.grupos.map((g) => ({ ...g, configurado: g.jid === actual })) };
  }

  /** Guarda la configuración; si cambió el enlace del grupo, el número vinculado se une a él. */
  async guardarConfig(
    conjunto: string,
    cambios: Partial<ConfigPagosWsp>,
    autor: string,
  ): Promise<{ success: boolean; message?: string; config?: ConfigPagosWsp }> {
    const prev = await this.getConfig(conjunto);
    const next: ConfigPagosWsp = {
      ...prev,
      grupo: cambios.grupo ?? prev.grupo,
      chat: cambios.chat ?? prev.chat,
      fondo: String(cambios.fondo ?? prev.fondo ?? 'Administración').trim() || 'Administración',
      induccion: cambios.induccion ?? !!prev.induccion,
      actualizadoPor: autor,
      actualizadoEn: new Date().toISOString(),
    };
    // Grupo elegido de la lista de grupos del número (sin enlace): es lo más
    // confiable, porque el enlace puede ser de otro grupo o de una comunidad.
    const elegido = String(cambios.grupoJid ?? '').trim();
    if (elegido) {
      const r = await this.whatsapp.gruposDelNumero(conjunto);
      if (!r.ok) return { success: false, message: r.message };
      const g = r.grupos.find((x) => x.jid === elegido);
      if (!g) return { success: false, message: 'El número del conjunto no está en ese grupo. Actualiza la lista y vuelve a elegirlo.' };
      Object.assign(next, { grupoEnlace: '', grupoJid: g.jid, grupoNombre: g.nombre });
    }
    const enlace = cambios.grupoEnlace !== undefined ? String(cambios.grupoEnlace || '').trim() : prev.grupoEnlace;
    if (!elegido && (enlace !== prev.grupoEnlace || (enlace && !prev.grupoJid))) {
      if (!enlace) {
        Object.assign(next, { grupoEnlace: '', grupoJid: '', grupoNombre: '', grupo: false });
      } else {
        const r = await this.whatsapp.unirseAGrupo(conjunto, enlace);
        if (!r.ok) return { success: false, message: r.message };
        Object.assign(next, { grupoEnlace: enlace, grupoJid: r.jid, grupoNombre: r.nombre });
      }
    }
    if (next.grupo && !next.grupoJid) return { success: false, message: 'Pega primero el enlace del grupo de WhatsApp.' };
    await this.firebase.db().ref(`config/pagos_wsp/${this.claveConj(conjunto)}`).set({ ...next, conjunto });
    this.aplicar(conjunto, next);
    return { success: true, config: next };
  }

  private aplicar(conjunto: string, c: ConfigPagosWsp) {
    this.whatsapp.configurarLectura(conjunto, { grupos: c.grupo && c.grupoJid ? [c.grupoJid] : [], chats: !!c.chat });
  }

  private async aplicarConfiguraciones() {
    if (!this.firebase.isEnabled()) return;
    const todas = (await this.firebase.liveVal<Record<string, any>>('config/pagos_wsp')) || {};
    for (const v of Object.values(todas)) {
      if (v?.conjunto && (v.grupo || v.chat)) this.aplicar(v.conjunto, { ...CONFIG_VACIA, ...v });
    }
  }

  async historial(conjunto: string, limite = 50): Promise<any[]> {
    const v = (await this.firebase.liveVal<Record<string, any>>(`wsp_pagos/registros/${this.claveConj(conjunto)}`)) || {};
    return Object.values(v)
      .sort((a: any, b: any) => String(b.fecha).localeCompare(String(a.fecha)))
      .slice(0, limite)
      .map((r: any) => ({ fecha: r.fecha, origen: r.origen, estado: r.estado, usuario: r.usuario || '', meses: r.meses || '', valor: r.valor || 0, motivo: r.motivo || '' }));
  }

  /** Aviso de mensajes sin leer (cola de lectura llena), si lo hay. */
  async alerta(conjunto: string): Promise<{ descartados: number; desde: string; ultimo: string } | null> {
    const v = await this.firebase.liveVal<any>(`wsp_pagos/alertas/${this.claveConj(conjunto)}`).catch(() => null);
    return v && Number(v.descartados) > 0 ? { descartados: Number(v.descartados), desde: String(v.desde || ''), ultimo: String(v.ultimo || '') } : null;
  }

  async borrarAlerta(conjunto: string): Promise<void> {
    await this.firebase.db().ref(`wsp_pagos/alertas/${this.claveConj(conjunto)}`).remove();
  }

  // ------------------------------------------------------------ mensajes
  /** Llamado por WhatsappService por cada mensaje entrante permitido. */
  private async atender(m: MensajeEntrante): Promise<void> {
    // Con #pago, o una foto (adjunta o citada) aunque no traiga #pago. El resto se ignora sin costo.
    const conMarca = !!m.texto && /#\s?pago\b/i.test(m.texto);
    if (!conMarca && !m.imagen?.length) return;
    const clave = this.claveConj(m.conjunto);
    const ahora = Date.now();
    this.ultimoPago.set(`${clave}|${m.responderA}`, ahora);
    if (this.ultimoPago.size > 2000) for (const [k, t] of this.ultimoPago) if (ahora - t > 3600_000) this.ultimoPago.delete(k);
    const previa = this.colas.get(clave) || Promise.resolve();
    const tarea = previa
      .catch(() => undefined)
      .then(async () => {
        const salida = await this.procesar(m);
        if (salida.reaccion && m.esGrupo) await this.whatsapp.reaccionar(m.conjunto, m.clave, salida.reaccion);
        if (salida.respuesta) await this.whatsapp.responder(m.conjunto, m.responderA, salida.respuesta);
        if (salida.aviso) await this.whatsapp.sendMessage(salida.aviso.telefono, salida.aviso.texto, m.conjunto);
      })
      .catch((e) => this.logger.error(`[pagos-wsp] ${m.conjunto}: ${e?.message}`));
    this.colas.set(clave, tarea);
    await tarea;
  }

  /** Lógica completa de un mensaje (sin enviar nada: devuelve qué responder). */
  async procesar(m: MensajeEntrante): Promise<Salida> {
    // Con #pago: formato con etiquetas o corto. Sin #pago (foto con texto libre):
    // solo unidad, meses y valor; nunca se pide corregir palabras.
    const conMarca = /#\s?pago\b/i.test(m.texto || '');
    if (!conMarca && !m.imagen?.length) return { estado: 'ignorado' };
    const parseado = conMarca ? parsearMensajePago(m.texto) : parsearMensajeLibre(m.texto || '');
    if (!parseado.esPago) return { estado: 'ignorado' };
    const conj = this.claveConj(m.conjunto);
    const origen = m.esGrupo ? 'grupo' : 'chat';
    const registrar = async (estado: Salida['estado'], extra: Record<string, any>) => {
      await this.firebase
        .db()
        .ref(`wsp_pagos/registros/${conj}/${this.safe(m.id)}`)
        .set({ fecha: new Date().toISOString(), origen, estado, remitente: normTelefono(m.telefono), imagenOrigen: m.imagenOrigen || null, ...extra })
        .catch(() => undefined);
    };

    // Ya procesado (WhatsApp puede reentregar el mismo mensaje).
    const ya = await this.firebase.liveVal<any>(`wsp_pagos/registros/${conj}/${this.safe(m.id)}`).catch(() => null);
    if (ya) return { estado: 'duplicado' };

    if (!m.imagen?.length) {
      const respuesta =
        'Para registrar el pago envía la *foto del comprobante* con el texto #pago en el pie de foto, o *responde a la foto* del comprobante escribiendo #pago.';
      await registrar('rechazado', { motivo: 'sin_imagen' });
      return { estado: 'rechazado', respuesta };
    }

    // Palabras que no se entendieron (p. ej. un mes mal escrito): mejor preguntar que adivinar.
    if (parseado.desconocidos.length) {
      const palabras = parseado.desconocidos.slice(0, 3).map((w) => `«${w}»`).join(', ');
      await registrar('rechazado', { motivo: `no_entendido: ${parseado.desconocidos.join(' ')}` });
      return {
        estado: 'rechazado',
        respuesta: `No entendí ${palabras}. Escribe el mes completo o abreviado (noviembre o nov) y vuelve a enviar la foto, por ejemplo:\n#pago Usuario: tu_usuario nov`,
        reaccion: m.esGrupo ? '❓' : undefined,
      };
    }

    // Mismo comprobante enviado antes (mismo archivo).
    const hash = createHash('sha256').update(m.imagen).digest('hex').slice(0, 32);
    const previos = (await this.firebase.liveVal<Record<string, any>>(`wsp_pagos/registros/${conj}`).catch(() => null)) || {};
    if (await this.comprobanteVigente(previos, (r) => r?.hash === hash)) {
      await registrar('duplicado', { motivo: 'imagen_repetida', hash });
      // En el grupo, sin #pago, no se responde (p. ej. alguien reenvía la misma captura).
      if (m.esGrupo && !conMarca) return { estado: 'duplicado' };
      return { estado: 'duplicado', respuesta: 'Este comprobante ya se había registrado. No lo volví a registrar.', reaccion: m.esGrupo ? '🔁' : undefined };
    }

    // Lectura del comprobante con IA (monto, autenticidad, cuenta de destino,
    // número de operación y concepto). Va ANTES de identificar a la persona:
    // solo se procesan transferencias a la llave o cuentas del conjunto.
    const fondo = (parseado.fondo || '').trim() || (await this.getConfig(m.conjunto)).fondo || 'Administración';
    const base64 = m.imagen.toString('base64');
    const ia = await this.payments
      .analyzeReceipt({ conjunto: m.conjunto, imageBase64: base64, validarDestino: true, tipoRecaudo: fondo })
      .catch(() => ({ success: false }) as any);
    const an = ia?.success ? ia.analysis : null;
    const filtro = filtroDestino(an);
    if (!filtro.ok) {
      // Una foto cualquiera del grupo (no es comprobante) no se anota: sería
      // ruido en el historial. Lo demás sí, para que el admin lo vea.
      const fotoCualquiera = m.esGrupo && !conMarca && filtro.motivo.startsWith('no_es_comprobante');
      if (!fotoCualquiera) await registrar('ignorado', { motivo: filtro.motivo, hash });
      // En el grupo no se responde (puede ser cualquier foto o un pago a otra
      // cuenta). En el chat privado, o si escribió #pago, se explica.
      if (m.esGrupo && !conMarca) return { estado: 'ignorado' };
      return { estado: 'ignorado', respuesta: filtro.respuesta, reaccion: m.esGrupo ? '❓' : undefined };
    }

    // Mismo número de operación ya registrado (el mismo pago en otra captura o reenviado).
    const numOp = String(an.numeroOperacion || '').replace(/[^A-Za-z0-9]/g, '');
    if (numOp.length >= 6 && (await this.comprobanteVigente(previos, (r) => r?.numOp === numOp))) {
      await registrar('duplicado', { motivo: 'operacion_repetida', numOp, hash });
      if (m.esGrupo && !conMarca) return { estado: 'duplicado' };
      return { estado: 'duplicado', respuesta: 'Ese pago (mismo número de operación) ya se había registrado. No lo volví a registrar.', reaccion: m.esGrupo ? '🔁' : undefined };
    }

    // ¿Quién paga? (usuario/documento/teléfono escritos, la unidad, o el teléfono que envía)
    const usuarios = conPropietario(((await this.firebase.liveValues<any>('mirror/usuarios')) || []) as any[]);
    const match = identificarPagador({ usuarios, conjunto: m.conjunto, parseado, telefonoRemitente: m.telefono, texto: m.texto });
    if (!match.ok) {
      await registrar('rechazado', { motivo: match.motivo, hash, numOp });
      const respuesta = !conMarca && match.motivo === 'sin_identificador'
        ? `Recibimos tu comprobante${ia.monto ? ` de ${pesos(Number(ia.monto))}` : ''}, pero no sé de qué unidad es. Responde a la foto con tu parcela y el mes, por ejemplo: *Parcela 16B – diciembre*.`
        : MENSAJE_MATCH[match.motivo];
      return { estado: 'rechazado', respuesta, reaccion: m.esGrupo ? '❓' : undefined };
    }
    const cuenta = match.cuenta.usuario;

    // Meses: los escritos; si no hay, los del concepto del comprobante ("Mes Diciembre 2026").
    if (!parseado.meses.length && an.concepto) parseado.meses = parsearMeses(String(an.concepto), false, []);
    const detectado = Number(ia.monto) || 0;
    const valor = parseado.valor || detectado || undefined;

    // Meses a pagar.
    const pagables = await this.payments.getPayableMonths(cuenta, fondo);
    const per = resolverPeriodos(pagables, parseado, valor);
    if (!per.ok) {
      await registrar('rechazado', { motivo: per.message, usuario: cuenta });
      return { estado: 'rechazado', respuesta: per.message };
    }

    // Marcas para la revisión del admin (mismas que usa la app). El destino ya
    // se verificó arriba (si no era el del conjunto, el pago no llega aquí).
    const flags: string[] = [];
    if (an.esAutentico === false) flags.push('MANIPULACION');
    if (parseado.valor && detectado && Math.abs(parseado.valor - detectado) > Math.max(1000, detectado * 0.02)) flags.push('MONTO');

    // Comprobante a Drive (si falla, el pago igual queda con la marca de WhatsApp).
    const secrets = await this.properties.getSecretsByConjunto(m.conjunto).catch(() => null);
    const nombreArchivo = `comprobante_${cuenta}_${per.periodos.map((p) => p.mes).join('-')}_${per.periodos[0].anio}_wsp_${Date.now()}.jpg`;
    const subida = await this.drive.uploadImage(base64, nombreArchivo, secrets?.driveFolderId || '').catch(() => ({ success: false }) as any);
    const viaFoto = m.imagenOrigen === 'citada' ? ' (respuesta a la foto)' : m.imagenOrigen === 'anterior' ? ' (foto enviada antes)' : '';
    const porUnidad = match.via === 'unidad'
      ? ` · por unidad ${match.cuenta.parcela || ''}${match.confirmado ? '' : ' (sin coincidencia de nombre ni teléfono: revisar)'}`
      : '';
    const nota = `WhatsApp ${origen} desde +57${normTelefono(m.telefono) || '?'}${viaFoto}${porUnidad}${numOp ? ` · op ${numOp}` : ''}`;
    const referencia = `${subida?.success && subida.directLink ? `IMG:${subida.directLink} | ` : ''}${nota}${flags.length ? ` [AI:${flags.join(',')}]` : ''}`;
    const porMes = valor ? Math.round(valor / per.periodos.length) : pagables.cuota || 0;

    const res = await this.payments.createPayments({
      usuario: cuenta,
      montoPerMonth: String(porMes),
      year: per.periodos[0].anio,
      periodos: per.periodos,
      estado: 'Pendiente',
      referencia,
      conjunto: match.cuenta.conjunto || m.conjunto,
      tipoRecaudo: fondo,
      pagadoPor: match.pagadoPor,
    });
    if (!res.success) {
      await registrar('rechazado', { motivo: res.message || 'no_creado', usuario: cuenta });
      return { estado: 'rechazado', respuesta: `No pude registrar el pago: ${res.message || 'inténtalo de nuevo.'}` };
    }

    const total = porMes * per.periodos.length;
    await registrar('registrado', {
      usuario: cuenta,
      ids: res.ids,
      hash,
      numOp: numOp || null,
      meses: listaMeses(per.periodos),
      valor: total,
      flags: flags.join(','),
      via: match.via,
    });

    const quien = `${nombreCorto(match.cuenta.nombre)}${match.cuenta.parcela ? ` · ${match.cuenta.parcela}` : ''}`;
    const avisos = flags.includes('MONTO') ? `\n⚠️ El valor escrito no coincide con el del comprobante (${pesos(detectado)}).` : '';
    const sugerencia = m.esGrupo && match.via === 'documento' ? '\n\nPor privacidad, en el grupo usa tu usuario o teléfono en vez del documento.' : '';
    const firma = m.esGrupo ? '' : FIRMA_REDES;
    const respuesta = `✅ Recibimos tu pago de ${listaMeses(per.periodos)} por ${pesos(total)} (${quien}). Queda en revisión de la administración.${avisos}${sugerencia}${firma}`;

    const telTitular = normTelefono(match.cuenta.phone || match.cuenta.telefono);
    const aviso =
      match.enviadoPorOtro && telTitular && telTitular !== normTelefono(m.telefono)
        ? { telefono: telTitular, texto: `ℹ️ Se registró un pago de ${listaMeses(per.periodos)} por ${pesos(total)} a tu nombre, enviado desde otro número. Queda en revisión. Si no lo reconoces, avisa a la administración.` }
        : undefined;
    return { estado: 'registrado', respuesta, reaccion: m.esGrupo ? '✅' : undefined, aviso, ids: res.ids };
  }

  // ------------------------------------------------------------ inducción
  /** Foto/texto sin #pago: si el conjunto tiene la inducción activa, se programa el mensaje privado. */
  private async programarInduccion(s: MensajeSinPago): Promise<void> {
    const conj = this.claveConj(s.conjunto);
    const quien = `${conj}|${s.responderA}`;
    if (!s.responderA || this.induccionesEnEspera.has(quien)) return;
    const cfg = await this.getConfig(s.conjunto);
    if (!cfg.induccion) return;
    const desde = Date.now();
    this.induccionesEnEspera.add(quien);
    const t = setTimeout(() => {
      this.enviarInduccion(s, cfg, desde)
        .catch((e) => this.logger.warn(`[pagos-wsp] inducción ${s.conjunto}: ${e?.message}`))
        .finally(() => this.induccionesEnEspera.delete(quien));
    }, PagosWspService.INDUCCION_ESPERA_MS);
    t.unref?.();
  }

  private async enviarInduccion(s: MensajeSinPago, cfg: ConfigPagosWsp, desde: number): Promise<void> {
    const conj = this.claveConj(s.conjunto);
    // Mandó el #pago mientras tanto (p. ej. respondiendo a la foto): nada que explicar.
    if ((this.ultimoPago.get(`${conj}|${s.responderA}`) || 0) >= desde) return;
    const tel = normTelefono(s.telefono);
    const ruta = `wsp_pagos/induccion/${conj}/${this.safe(tel || s.responderA)}`;
    const previa = await this.firebase.liveVal<any>(ruta).catch(() => null);
    if (!debeInducir(previa?.fecha, Date.now(), PagosWspService.INDUCCION_PERIODO_MS)) return;

    // Personaliza con el residente del celular (mes pendiente y cuota), si se identifica.
    let mes: string | undefined;
    let valor: number | undefined;
    let nombre: string | undefined;
    if (tel) {
      try {
        const usuarios = conPropietario(((await this.firebase.liveValues<any>('mirror/usuarios')) || []) as any[]);
        const match = identificarPagador({ usuarios, conjunto: s.conjunto, parseado: { esPago: true, meses: [], desconocidos: [] }, telefonoRemitente: tel });
        if (match.ok) {
          nombre = nombreCorto(match.persona.nombre);
          const pagables = await this.payments.getPayableMonths(match.cuenta.usuario, cfg.fondo || 'Administración');
          mes = pagables.primeroPagable?.mes;
          valor = pagables.cuota || undefined;
        }
      } catch {
        /* sin personalizar */
      }
    }
    const texto = mensajeInduccion({ tipo: s.tipo, telefono: tel, mes, valor, nombre, grupoNombre: s.esGrupo ? cfg.grupoNombre : undefined });
    const ok = await this.whatsapp.responder(s.conjunto, s.responderA, texto);
    if (ok) {
      await this.firebase
        .db()
        .ref(ruta)
        .set({ fecha: new Date().toISOString(), origen: s.esGrupo ? 'grupo' : 'chat', tipo: s.tipo })
        .catch(() => undefined);
    }
  }

  /**
   * ¿Este comprobante (mismo archivo o mismo número de operación) ya está en un
   * pago vigente? Si el admin rechazó (o eliminó)
   * todos los pagos que creó, se permite reenviarlo.
   */
  private async comprobanteVigente(previos: Record<string, any>, mismo: (r: any) => boolean): Promise<boolean> {
    for (const r of Object.values(previos)) {
      if (!mismo(r) || r?.estado !== 'registrado') continue;
      const ids: string[] = Array.isArray(r.ids) ? r.ids : [];
      if (!ids.length) return true;
      for (const id of ids) {
        const pago = await this.firebase.liveVal<any>(`mirror/pagos/${this.safe(id)}`).catch(() => null);
        if (pago && String(pago.estado || '').toLowerCase() !== 'rechazado') return true;
      }
    }
    return false;
  }

  private safe(s: string) {
    return String(s || '').replace(/[.#$/\[\]]/g, '_');
  }
}

