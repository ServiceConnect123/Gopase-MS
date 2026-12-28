import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { UsersService } from '../users/users.service';
import { PlansService } from '../plans/plans.service';
import { estadoPlan } from '../consola/consola.rules';
import { claveTemporalAleatoria } from '../auth/clave-temporal.util';
import { frontendUrl } from '../common/app-env';
import { normUnidades } from '../plans/pricing';
import { ConjuntoPartner, P, PartnersCoreService } from './partners-core.service';
import {
  Comision, Prospecto, RESERVA_DIAS, armarLiquidacion, diaCO, enEspera, esMes, esUrlSegura, limpiar, liquidacionId,
  estadoProspecto, mesCO, mismoLugar, normNombre, otraDireccion, reservado, reservasDe, ubicacionDe, safeKey, slug, sumarDias, validarAcuerdo,
} from './partners.rules';

type R<T = {}> = Promise<{ success: boolean; message?: string } & Partial<T>>;

const TIPOS_KIT = ['video', 'diapositivas', 'guion', 'imagenes', 'pdf'];
const MOMENTOS_KIT = ['preparar', 'contacto', 'presentar', 'dudas', 'cerrar'];
const suma = (xs: Comision[]) => xs.reduce((n, c) => n + c.valor, 0);

@Injectable()
export class PartnersService {
  private readonly logger = new Logger(PartnersService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly core: PartnersCoreService,
    private readonly users: UsersService,
    private readonly plans: PlansService,
  ) {}

  private ref(path: string) {
    return this.firebase.db().ref(path);
  }

  private enlace(codigo: string): string {
    return `${frontendUrl()}/r/${codigo}`;
  }

  private async perfil(id: string): Promise<any | null> {
    return id ? this.core.leer(`${P.perfiles}/${safeKey(id)}`) : null;
  }

  // -------------------------------------------------------------- vistas

  /** Conjuntos del partner con lo único que puede ver: nombre, plan y si pagó. */
  private async conjuntosDe(partnerId: string, comisiones: Comision[], admin: boolean) {
    const [asignados, conjuntos, planes] = await Promise.all([
      this.core.lista<ConjuntoPartner>(P.conjuntos),
      this.core.leer<Record<string, any>>('mirror/conjuntos'),
      this.plans.list().catch(() => [] as any[]),
    ]);
    return asignados
      .filter((a) => a.partnerId === partnerId)
      .map((a) => {
        const c = (conjuntos || {})[safeKey(a.conjuntoId)];
        const plan = planes.find((p) => p.id === c?.planId);
        const est = c ? estadoPlan(c, plan?.nombre ?? null) : null;
        const mias = comisiones.filter((x) => x.partnerId === partnerId && x.conjuntoId === a.conjuntoId && !x.anulada && x.tipo === 'pago');
        const ultima = mias.sort((x, y) => y.fecha.localeCompare(x.fecha))[0];
        return {
          id: a.conjuntoId,
          nombre: c?.nombre || a.conjunto,
          plan: plan?.nombre || 'Sin elegir',
          ciclo: c?.ciclo === 'anual' ? 'anual' : 'mensual',
          unidades: Number(c?.unidades) || 0,
          estado: !c ? 'retirado' : est!.estado,
          pruebaHasta: c?.trial === true ? String(c?.trialHasta || '') : '',
          desde: a.desde,
          origen: a.origen,
          conflicto: a.conflicto || '',
          // Dónde queda: solo para el superAdmin.
          ...(admin ? { ...ubicacionDe(c), motivo: a.motivo || '' } : {}),
          ultimoPago: ultima ? diaCO(new Date(ultima.fecha)) : '',
          ultimaComision: ultima?.valor || 0,
          enEsperaHasta: ultima && !ultima.liquidacionId && ultima.disponibleDesde > this.core.hoy() ? ultima.disponibleDesde : '',
        };
      })
      .sort((x, y) => x.nombre.localeCompare(y.nombre, 'es'));
  }

  private async prospectosDe(partnerId: string, admin: boolean): Promise<Prospecto[]> {
    const ahora = new Date();
    return (await this.core.lista<Prospecto>(P.prospectos))
      .filter((p) => p.partnerId === partnerId && reservado(p, ahora))
      .sort((a, b) => b.creadoEn.localeCompare(a.creadoEn))
      .map((p) => (admin ? { ...p, estado: estadoProspecto(p, ahora) } : this.paraPartner(p)));
  }

  /** Sin el otro conjunto o partner con el que se confunde. */
  private paraPartner({ revisarCon, ...p }: Prospecto): Prospecto {
    return p;
  }

  /** Últimos meses con movimiento + el actual, del más nuevo al más viejo. */
  private mesesDe(partnerId: string, comisiones: Comision[], guardadas: Record<string, any>) {
    const ahora = new Date();
    const actual = mesCO(ahora);
    const meses = new Set<string>([actual]);
    for (const c of comisiones) if (c.partnerId === partnerId && !c.anulada && c.mes <= actual) meses.add(c.mes);
    for (const l of Object.values(guardadas)) if (l?.partnerId === partnerId && l?.pagadaEn) meses.add(l.mes);
    return Array.from(meses).sort().reverse().slice(0, 13)
      .map((mes) => armarLiquidacion(comisiones, partnerId, mes, guardadas[liquidacionId(partnerId, mes)], ahora));
  }

  private async detalle(partnerId: string, admin: boolean) {
    const [comisiones, guardadas, prospectos] = await Promise.all([
      this.core.comisiones(),
      this.core.leer<Record<string, any>>(P.liquidaciones),
      this.prospectosDe(partnerId, admin),
    ]);
    const conjuntos = await this.conjuntosDe(partnerId, comisiones, admin);
    const espera = enEspera(comisiones, partnerId, new Date());
    return {
      conjuntos,
      prospectos,
      meses: this.mesesDe(partnerId, comisiones, guardadas || {}),
      enEspera: { total: suma(espera), items: espera },
    };
  }

  // ----------------------------------------------------------- superAdmin

  async listar(mesRaw?: string) {
    const mes = esMes(mesRaw) ? String(mesRaw) : mesCO(new Date());
    const ahora = new Date();
    const [perfiles, asignados, comisiones, guardadas, pedidos, prospectos] = await Promise.all([
      this.core.lista<any>(P.perfiles),
      this.core.lista<ConjuntoPartner>(P.conjuntos),
      this.core.comisiones(),
      this.core.leer<Record<string, any>>(P.liquidaciones),
      this.core.lista<any>(P.pedidos),
      this.core.lista<Prospecto>(P.prospectos),
    ]);
    const partners = perfiles
      .map((p) => {
        const suyos = asignados.filter((a) => a.partnerId === p.id);
        const delMes = comisiones.filter((c) => c.partnerId === p.id && c.tipo === 'pago' && !c.anulada && mesCO(new Date(c.fecha)) === mes);
        const liq = armarLiquidacion(comisiones, p.id, mes, guardadas?.[liquidacionId(p.id, mes)], ahora);
        return {
          id: p.id, nombre: p.nombre, ciudad: p.ciudad || '', tipo: p.tipo, codigo: p.codigo,
          porcentaje: p.porcentaje, duracion: p.duracion, estado: p.estado,
          conjuntos: suyos.length,
          pagaron: new Set(delMes.map((c) => c.conjuntoId)).size,
          porRevisar: suyos.filter((a) => a.conflicto === 'por_revisar').length,
          ventas: delMes.reduce((n, c) => n + c.base, 0),
          porPagar: liq.total,
          liquidacion: liq.estado,
          enEspera: suma(enEspera(comisiones, p.id, ahora)),
        };
      })
      .sort((a, b) => b.ventas - a.ventas || a.nombre.localeCompare(b.nombre, 'es'));
    return { success: true, data: { mes, partners, pedidosKit: pedidos.filter((x) => !x.resuelto).length, prospectosPorRevisar: prospectos.filter((x) => estadoProspecto(x, ahora) === 'por_revisar').length } };
  }

  /** Prospectos de todos los partners, del más nuevo al más viejo. */
  async prospectos() {
    const ahora = new Date();
    const [lista, perfiles, conjuntos] = await Promise.all([
      this.core.lista<Prospecto>(P.prospectos),
      this.core.leer<Record<string, any>>(P.perfiles),
      this.core.leer<Record<string, any>>('mirror/conjuntos'),
    ]);
    const data = lista
      .map((p) => ({
        ...p, estado: estadoProspecto(p, ahora), partner: perfiles?.[safeKey(p.partnerId)]?.nombre || 'Partner retirado',
        registradoComo: p.conjuntoId ? String(conjuntos?.[safeKey(p.conjuntoId)]?.nombre || '') : '',
      }))
      .sort((a, b) => b.creadoEn.localeCompare(a.creadoEn));
    return { success: true, data };
  }

  /** El superAdmin decide si un prospecto es otro conjunto o el mismo que ya estaba. */
  async resolverProspecto(id: string, distinto: boolean): R {
    const path = `${P.prospectos}/${safeKey(id)}`;
    const p = await this.core.leer<Prospecto>(path);
    if (!p || estadoProspecto(p, new Date()) !== 'por_revisar') return { success: false, message: 'Ese prospecto ya no está por revisar.' };
    await this.ref(path).update({ revisar: null, ...(distinto ? {} : { descartado: true }) });
    return { success: true, message: distinto ? `${p.nombre} queda reservado hasta el vencimiento.` : 'La reserva se retiró: es el mismo conjunto.' };
  }

  async crear(dto: any): R<{ data: any }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const nombre = limpiar(dto?.nombre, 80);
    const telefono = String(dto?.telefono ?? '').replace(/\D/g, '');
    const email = limpiar(dto?.email, 120).toLowerCase();
    if (nombre.length < 3) return { success: false, message: 'Escribe el nombre del partner (mínimo 3 letras).' };
    if (telefono.length < 10 || telefono.length > 15) return { success: false, message: 'El celular debe tener al menos 10 dígitos.' };
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { success: false, message: 'El correo no es válido.' };
    const acuerdo = validarAcuerdo(dto);
    if (acuerdo.ok === false) return { success: false, message: acuerdo.message };

    const codigo = await this.codigoLibre(slug(nombre));
    if (!codigo) return { success: false, message: 'El nombre debe contener letras o números.' };
    // Usuario con prefijo: no choca con los residentes ni ocupa su nombre.
    const base = `partner${normNombre(nombre).replace(/ /g, '').slice(0, 24)}`;
    const u = await this.users.create(
      { usuario: base, email, authEmailSintetico: true, nombre, rol: 'partner', phone: telefono, conjunto: '' },
      { unico: true },
    );
    if (!u.success && /ya existe/i.test(u.message || '')) return { success: false, message: 'Ya hay un partner con ese nombre. Agrega un apellido o la ciudad.' };
    if (!u.success || !u.usuario) return { success: false, message: u.message || 'No se pudo crear el acceso.' };

    const perfil = {
      id: safeKey(u.usuario), usuario: u.usuario, nombre,
      tipo: dto?.tipo === 'empresa' ? 'empresa' : 'persona',
      documento: limpiar(dto?.documento, 30), telefono, email, ciudad: limpiar(dto?.ciudad, 80),
      codigo, porcentaje: acuerdo.porcentaje, duracion: acuerdo.duracion, estado: 'activo',
      creadoEn: new Date().toISOString(),
    };
    try {
      await this.ref(`${P.perfiles}/${perfil.id}`).set(perfil);
    } catch (e: any) {
      this.logger.error(`[partners] crear ${perfil.id}: ${e?.message}`);
      return { success: false, message: 'Se creó el usuario pero no el partner. Intenta de nuevo con otro nombre o escribe a soporte.' };
    }
    return { success: true, data: { ...perfil, enlace: this.enlace(codigo), claveTemporal: u.claveTemporal || '' } };
  }

  private async codigoLibre(base: string): Promise<string> {
    if (!base) return '';
    const usados = new Set((await this.core.lista<any>(P.perfiles)).map((p) => p.codigo));
    if (!usados.has(base)) return base;
    for (let n = 2; n < 100; n++) if (!usados.has(`${base}-${n}`)) return `${base}-${n}`;
    return '';
  }

  async ver(id: string): R<{ data: any }> {
    const p = await this.perfil(id);
    if (!p) return { success: false, message: 'El partner no existe.' };
    return { success: true, data: { perfil: { ...p, enlace: this.enlace(p.codigo) }, ...(await this.detalle(p.id, true)) } };
  }

  async editar(id: string, dto: any): R {
    const p = await this.perfil(id);
    if (!p) return { success: false, message: 'El partner no existe.' };
    const patch: Record<string, any> = {};
    if (dto?.porcentaje !== undefined || dto?.duracion !== undefined) {
      const a = validarAcuerdo({ porcentaje: dto.porcentaje ?? p.porcentaje, duracion: dto.duracion ?? p.duracion });
      if (a.ok === false) return { success: false, message: a.message };
      patch.porcentaje = a.porcentaje;
      patch.duracion = a.duracion;
    }
    if (dto?.estado !== undefined) {
      if (!['activo', 'pausado'].includes(dto.estado)) return { success: false, message: 'Estado no válido.' };
      patch.estado = dto.estado;
    }
    for (const [k, max] of [['documento', 30], ['ciudad', 80]] as const) if (dto?.[k] !== undefined) patch[k] = limpiar(dto[k], max);
    if (dto?.telefono !== undefined) {
      const t = String(dto.telefono).replace(/\D/g, '');
      if (t.length < 10 || t.length > 15) return { success: false, message: 'El celular debe tener al menos 10 dígitos.' };
      patch.telefono = t;
    }
    if (!Object.keys(patch).length) return { success: false, message: 'No hay cambios para guardar.' };
    await this.ref(`${P.perfiles}/${p.id}`).update(patch);
    return { success: true, message: 'Cambios guardados. Lo ya ganado no cambia.' };
  }

  /** Clave temporal nueva para enviársela a mano. La anterior deja de servir. */
  async nuevoAcceso(id: string): R<{ data: { usuario: string; claveTemporal: string } }> {
    const p = await this.perfil(id);
    if (!p) return { success: false, message: 'El partner no existe.' };
    const claveTemporal = claveTemporalAleatoria();
    const auth = this.firebase.auth();
    await auth.updateUser(p.id, { password: claveTemporal });
    const rec = await auth.getUser(p.id);
    await auth.setCustomUserClaims(p.id, { ...(rec.customClaims || {}), mustChangePassword: true });
    return { success: true, data: { usuario: p.usuario, claveTemporal } };
  }

  /** Conjuntos que se pueden asignar (los que no tienen partner). */
  async conjuntosLibres() {
    const [conjuntos, asignados] = await Promise.all([
      this.core.leer<Record<string, any>>('mirror/conjuntos'),
      this.core.leer<Record<string, any>>(P.conjuntos),
    ]);
    const data = Object.entries(conjuntos || {})
      .filter(([k]) => !(asignados || {})[k])
      .map(([k, v]) => ({ id: k, nombre: String(v?.nombre || k) }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    return { success: true, data };
  }

  async asignar(id: string, conjuntoId: string): R {
    const p = await this.perfil(id);
    if (!p) return { success: false, message: 'El partner no existe.' };
    const key = safeKey(conjuntoId);
    const c = key ? await this.core.leer<any>(`mirror/conjuntos/${key}`) : null;
    if (!c) return { success: false, message: 'El conjunto no existe.' };
    const reg: ConjuntoPartner = {
      conjuntoId: key, conjunto: String(c.nombre || ''), partnerId: p.id, origen: 'asignado', planEnlace: '', conflicto: '', desde: new Date().toISOString(),
    };
    const t = await this.ref(`${P.conjuntos}/${key}`).transaction((a: any) => (a?.partnerId ? undefined : reg));
    if (!t.committed) return { success: false, message: 'Ese conjunto ya tiene partner. Quítalo primero.' };
    return { success: true, message: `${reg.conjunto} quedó a nombre de ${p.nombre}. Gana desde el siguiente pago.` };
  }

  async quitar(id: string, conjuntoId: string): R {
    const path = `${P.conjuntos}/${safeKey(conjuntoId)}`;
    const a = await this.core.leer<ConjuntoPartner>(path);
    if (!a || a.partnerId !== safeKey(id)) return { success: false, message: 'Ese conjunto no es de este partner.' };
    await this.ref(path).remove();
    return { success: true, message: 'El conjunto ya no genera comisiones. Lo ganado se conserva.' };
  }

  /** El partner declaró que administra el conjunto: se acepta o se le quita. */
  async resolverConflicto(conjuntoId: string, aprobar: boolean): R {
    const key = safeKey(conjuntoId);
    const a = await this.core.leer<ConjuntoPartner>(`${P.conjuntos}/${key}`);
    if (!a || a.conflicto !== 'por_revisar') return { success: false, message: 'No hay nada por revisar en ese conjunto.' };
    const pendientes = (await this.core.comisiones()).filter((c) => c.conjuntoId === key && c.enRevision && !c.anulada);
    const cambios: Record<string, any> = {};
    const actual = mesCO(new Date());
    for (const c of pendientes) {
      cambios[`${P.comisiones}/${c.id}/${aprobar ? 'enRevision' : 'anulada'}`] = aprobar ? null : true;
      // Su mes pudo pagarse mientras estaba en revisión: entra en el actual.
      if (aprobar && c.mes < actual) cambios[`${P.comisiones}/${c.id}/mes`] = actual;
    }
    if (aprobar) cambios[`${P.conjuntos}/${key}/conflicto`] = 'aprobado';
    else cambios[`${P.conjuntos}/${key}`] = null;
    await this.ref('').update(cambios);
    return { success: true, message: aprobar ? 'Aprobado: el partner gana comisión por este conjunto.' : 'El conjunto quedó sin partner.' };
  }

  // --------------------------------------------------------- liquidaciones

  async liquidaciones(mesRaw: string): R<{ data: any }> {
    if (!esMes(mesRaw)) return { success: false, message: 'Mes no válido.' };
    const ahora = new Date();
    const [perfiles, comisiones, guardadas] = await Promise.all([
      this.core.lista<any>(P.perfiles), this.core.comisiones(), this.core.leer<Record<string, any>>(P.liquidaciones),
    ]);
    const filas = perfiles
      .map((p) => ({
        ...armarLiquidacion(comisiones, p.id, mesRaw, guardadas?.[liquidacionId(p.id, mesRaw)], ahora),
        nombre: p.nombre, porcentaje: p.porcentaje, pago: p.pago || null,
        enEspera: enEspera(comisiones, p.id, ahora),
      }))
      .filter((l) => l.items.length || l.pagadaEn)
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    return { success: true, data: { mes: mesRaw, abierta: mesRaw >= mesCO(ahora), filas } };
  }

  /**
   * Marca como pagada la liquidación (la transferencia se hace por fuera). El
   * total que vio el superAdmin debe seguir igual: si entró algo entre tanto, se
   * rechaza para que lo revise de nuevo.
   */
  async pagar(partnerId: string, mes: string, dto: any, quien: string): R {
    if (!esMes(mes)) return { success: false, message: 'Mes no válido.' };
    const p = await this.perfil(partnerId);
    if (!p) return { success: false, message: 'El partner no existe.' };
    const id = liquidacionId(p.id, mes);
    const guardada = await this.core.leer<any>(`${P.liquidaciones}/${id}`);
    const l = armarLiquidacion(await this.core.comisiones(), p.id, mes, guardada, new Date());
    if (l.estado === 'pagada') return { success: false, message: 'Esta liquidación ya está pagada.' };
    if (l.estado === 'abierta') return { success: false, message: 'El mes todavía no cierra.' };
    if (l.estado === 'sin_saldo') return { success: false, message: 'No hay saldo por pagar en este mes.' };
    if (l.estado === 'falta_soporte') return { success: false, message: 'Falta que el partner suba su cuenta de cobro o factura.' };
    if (Number(dto?.total) !== l.total) return { success: false, message: 'El total cambió desde que abriste la pantalla. Revísalo de nuevo.' };
    const retenciones = Math.round(Number(dto?.retenciones) || 0);
    if (retenciones < 0 || retenciones >= l.total) return { success: false, message: 'Las retenciones deben ser menores que el total.' };
    const comprobanteUrl = dto?.comprobanteUrl ? String(dto.comprobanteUrl) : '';
    if (comprobanteUrl && !esUrlSegura(comprobanteUrl)) return { success: false, message: 'El comprobante no es válido.' };

    // Bloqueo: dos clics no pagan dos veces.
    const pagadaEn = new Date().toISOString();
    const t = await this.ref(`${P.liquidaciones}/${id}`).transaction((a: any) =>
      a?.pagadaEn ? undefined : {
        ...(a || {}), id, partnerId: p.id, mes, total: l.total, retenciones, neto: l.total - retenciones,
        referencia: limpiar(dto?.referencia, 60), comprobanteUrl, pagadaEn, pagadaPor: quien,
      });
    if (!t.committed) return { success: false, message: 'Esta liquidación ya está pagada.' };
    const cambios: Record<string, any> = {};
    for (const c of l.items) cambios[`${P.comisiones}/${c.id}/liquidacionId`] = id;
    await this.ref('').update(cambios);
    return { success: true, message: `Liquidación de ${p.nombre} marcada como pagada.` };
  }

  // --------------------------------------------------------------- partner

  async resumen(uid: string): R<{ data: any }> {
    const p = await this.perfil(uid);
    if (!p) return { success: false, message: 'Tu cuenta de partner ya no está activa. Escríbenos.' };
    const { conjuntos, prospectos, meses, enEspera: espera } = await this.detalle(p.id, false);
    return {
      success: true,
      data: {
        perfil: {
          id: p.id, nombre: p.nombre, codigo: p.codigo, telefono: p.telefono, porcentaje: p.porcentaje, duracion: p.duracion,
          estado: p.estado, enlace: this.enlace(p.codigo), pago: p.pago || null,
        },
        conjuntos, prospectos, meses, enEspera: espera,
      },
    };
  }

  async registrarProspecto(uid: string, dto: any): R<{ data: Prospecto }> {
    const p = await this.perfil(uid);
    if (!p) return { success: false, message: 'Tu cuenta de partner ya no está activa. Escríbenos.' };
    if (p.estado === 'pausado') return { success: false, message: 'Tu cuenta está pausada: no puedes registrar conjuntos nuevos. Escríbenos.' };
    const nombre = limpiar(dto?.nombre, 80);
    if (normNombre(nombre).length < 3) return { success: false, message: 'Escribe el nombre del conjunto (mínimo 3 letras).' };
    if (dto?.autorizacion !== true) return { success: false, message: 'Confirma que el contacto te autorizó a compartir sus datos.' };
    // Las versiones viejas de la app no envían la dirección: solo se exige si viene el campo.
    const ciudad = limpiar(dto?.ciudad, 80);
    const direccion = limpiar(dto?.direccion, 150);
    if (dto?.direccion !== undefined) {
      if (ciudad.length < 3) return { success: false, message: 'Escribe la ciudad del conjunto.' };
      if (direccion.length < 5) return { success: false, message: 'Escribe la dirección del conjunto.' };
    }
    const unidades = normUnidades(dto?.unidades);
    if (!unidades) return { success: false, message: 'Escribe cuántas unidades tiene el conjunto.' };
    const ahora = new Date();
    const [conjuntos, prospectos] = await Promise.all([this.core.lista<any>('mirror/conjuntos'), this.core.lista<Prospecto>(P.prospectos)]);
    if (prospectos.filter((x) => x.partnerId === p.id && reservado(x, ahora)).length >= 50) {
      return { success: false, message: 'Tienes 50 prospectos reservados. Espera a que alguno empiece su prueba o venza.' };
    }
    // Mismo nombre y ciudad. Si las direcciones son distintas puede ser otro
    // conjunto: se acepta y el superAdmin decide.
    const lugar = { nombre, ciudad, direccion };
    const clientes = conjuntos.map((c) => ({ nombre: String(c?.nombre || ''), ...ubicacionDe(c) })).filter((c) => c.nombre && mismoLugar(c, lugar));
    const reservas = reservasDe(prospectos, lugar, ahora);
    // Mismo texto en los dos casos: no dice quién lo tiene.
    if ([...clientes, ...reservas].some((x) => !otraDireccion(x.direccion, direccion))) {
      return { success: false, message: 'Este conjunto ya es cliente de GoPase o está reservado. Si crees que es un error, escribe a soporte.' };
    }
    const revisarCon = clientes.length
      ? `${clientes[0].nombre}, ya es cliente (${clientes[0].direccion})`
      : reservas.length
        ? `${reservas[0].nombre}, reservado por ${(await this.perfil(reservas[0].partnerId))?.nombre || 'otro partner'} (${reservas[0].direccion})`
        : '';
    const id = `${ahora.getTime()}${Math.floor(Math.random() * 900 + 100)}`;
    const data: Prospecto = {
      id, partnerId: p.id, nombre, ciudad, direccion, unidades,
      contacto: limpiar(dto?.contacto, 80), telefono: String(dto?.telefono ?? '').replace(/\D/g, '').slice(0, 15),
      conflicto: dto?.conflicto === true, creadoEn: ahora.toISOString(), venceEl: sumarDias(diaCO(ahora), RESERVA_DIAS),
      ...(revisarCon ? { revisar: true, revisarCon } : {}),
    };
    await this.ref(`${P.prospectos}/${id}`).set(data);
    return { success: true, data: this.paraPartner(data) };
  }

  async guardarPago(uid: string, dto: any): R {
    const p = await this.perfil(uid);
    if (!p) return { success: false, message: 'Tu cuenta de partner ya no está activa. Escríbenos.' };
    const titular = limpiar(dto?.titular, 80);
    if (titular.length < 3) return { success: false, message: 'Escribe el nombre del titular.' };
    let pago: Record<string, string>;
    if (dto?.tipo === 'cuenta') {
      const banco = limpiar(dto?.banco, 40);
      const numero = String(dto?.numero ?? '').replace(/\D/g, '');
      if (!banco || numero.length < 6 || numero.length > 20) return { success: false, message: 'Revisa el banco y el número de cuenta.' };
      pago = { tipo: 'cuenta', banco, numero, tipoCuenta: dto?.tipoCuenta === 'Corriente' ? 'Corriente' : 'Ahorros', titular };
    } else {
      const llave = limpiar(dto?.llave, 80);
      if (llave.length < 4) return { success: false, message: 'Escribe tu llave Bre-B.' };
      pago = { tipo: 'breb', llave, titular };
    }
    await this.ref(`${P.perfiles}/${p.id}/pago`).set({ ...pago, actualizadoEn: new Date().toISOString() });
    return { success: true, message: 'Datos de pago guardados.' };
  }

  async subirSoporte(uid: string, mes: string, url: unknown): R {
    const p = await this.perfil(uid);
    if (!p) return { success: false, message: 'Tu cuenta de partner ya no está activa. Escríbenos.' };
    if (!esMes(mes) || mes >= mesCO(new Date())) return { success: false, message: 'Podrás subirla cuando cierre el mes.' };
    if (!esUrlSegura(url)) return { success: false, message: 'No se pudo leer el archivo. Intenta de nuevo.' };
    const id = liquidacionId(p.id, mes);
    const t = await this.ref(`${P.liquidaciones}/${id}`).transaction((a: any) =>
      a?.pagadaEn ? undefined : { ...(a || {}), id, partnerId: p.id, mes, soporteUrl: String(url), soporteEn: new Date().toISOString() });
    if (!t.committed) return { success: false, message: 'Esta liquidación ya está pagada.' };
    return { success: true, message: 'Cuenta de cobro recibida.' };
  }

  // ------------------------------------------------------------------- kit

  /** Material que agregó el superAdmin (los guiones y videos base van en la app). */
  async kit(soloPublicado: boolean) {
    const mes = mesCO(new Date());
    const [items, usos, pedidos] = await Promise.all([
      this.core.lista<any>(P.kit),
      soloPublicado ? null : this.core.leer<Record<string, any>>(P.usos),
      soloPublicado ? [] : this.core.lista<any>(P.pedidos),
    ]);
    const data = items.filter((i) => !soloPublicado || i.publicado === true).sort((a, b) => String(b.creadoEn).localeCompare(String(a.creadoEn)));
    if (soloPublicado) return { success: true, data: { items: data } };
    const usosMes: Record<string, number> = {};
    for (const [id, m] of Object.entries(usos || {})) usosMes[id] = Number((m as any)?.[mes]) || 0;
    return { success: true, data: { items: data, usosMes, pedidos: pedidos.filter((x) => !x.resuelto).sort((a, b) => b.creadoEn.localeCompare(a.creadoEn)) } };
  }

  async guardarMaterial(dto: any, id?: string): R<{ id: string }> {
    const nombre = limpiar(dto?.nombre, 100);
    if (nombre.length < 3) return { success: false, message: 'Escribe el nombre del material.' };
    if (!TIPOS_KIT.includes(dto?.tipo)) return { success: false, message: 'Elige el tipo de material.' };
    if (!MOMENTOS_KIT.includes(dto?.momento)) return { success: false, message: 'Elige el momento de la venta.' };
    if (!esUrlSegura(dto?.url)) return { success: false, message: 'Pega un enlace que empiece por https://' };
    const key = safeKey(id || `m${Date.now().toString(36)}`);
    const prev = id ? await this.core.leer<any>(`${P.kit}/${key}`) : null;
    if (id && !prev) return { success: false, message: 'El material no existe.' };
    await this.ref(`${P.kit}/${key}`).set({
      id: key, nombre, tipo: dto.tipo, momento: dto.momento, url: String(dto.url), descripcion: limpiar(dto?.descripcion, 200),
      compartible: dto?.compartible !== false, publicado: dto?.publicado !== false, creadoEn: prev?.creadoEn || new Date().toISOString(),
    });
    return { success: true, id: key, message: 'Material guardado.' };
  }

  async borrarMaterial(id: string): R {
    await this.ref(`${P.kit}/${safeKey(id)}`).remove();
    return { success: true, message: 'Material eliminado.' };
  }

  async registrarUso(id: string): R {
    const key = safeKey(id).slice(0, 60);
    if (!/^[\w-]+$/.test(key)) return { success: false, message: 'Material no válido.' };
    await this.ref(`${P.usos}/${key}/${mesCO(new Date())}`).transaction((n: any) => (Number(n) || 0) + 1);
    return { success: true };
  }

  async pedirMaterial(uid: string, textoRaw: unknown): R {
    const p = await this.perfil(uid);
    if (!p) return { success: false, message: 'Tu cuenta de partner ya no está activa. Escríbenos.' };
    const texto = limpiar(textoRaw, 500);
    if (texto.length < 5) return { success: false, message: 'Cuéntanos qué te preguntaron.' };
    const id = `${Date.now()}`;
    await this.ref(`${P.pedidos}/${id}`).set({ id, partnerId: p.id, partner: p.nombre, texto, creadoEn: new Date().toISOString() });
    return { success: true, message: 'Recibido. Lo revisamos para agregarlo al kit.' };
  }

  async resolverPedido(id: string): R {
    const path = `${P.pedidos}/${safeKey(id)}`;
    if (!(await this.core.leer(path))) return { success: false, message: 'El pedido no existe.' };
    await this.ref(path).update({ resuelto: true });
    return { success: true };
  }

  // --------------------------------------------------------------- público

  /** Lo que muestra la página del enlace de venta. Nunca la comisión. */
  async publico(codigo: string) {
    const c = String(codigo ?? '').trim().toLowerCase();
    const p = c && this.firebase.isEnabled() ? (await this.core.lista<any>(P.perfiles)).find((x) => String(x.codigo).toLowerCase() === c) : null;
    if (!p || p.estado === 'pausado') return { success: false, message: 'Este enlace ya no está activo.' };
    return { success: true, data: { codigo: p.codigo, nombre: p.nombre, telefono: p.telefono } };
  }
}
