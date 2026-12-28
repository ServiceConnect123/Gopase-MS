import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { UsersService } from '../users/users.service';
import { UsersInviteService } from '../users/users-invite.service';
import {
  DatosInquilino,
  conPropietario,
  ROL_INQUILINO,
  esInquilino,
  estadoInquilino,
  puedePagarPorCuenta,
  resumenParaSesion,
  validarArriendo,
  errorCelularInquilino,
  cambioIdentidad,
} from './tenant-rules';

const MIRROR_USERS = 'mirror/usuarios';

export interface TenantInput {
  nombre?: string;
  documentType?: string;
  documentNumber?: string;
  phone?: string;
  email?: string;
  placa1?: string;
  placa2?: string;
  inicio?: string;
  fin?: string;
  pagaAdministracion?: boolean;
  puedeReservar?: boolean;
  /** Al crear: enviar usuario y contraseña temporal por WhatsApp. */
  enviarAcceso?: boolean;
}

type Resultado = { success: boolean; message?: string; [k: string]: any };

/**
 * Inquilinos creados por el propietario de una unidad (rol "inquilino").
 * Ver reglas en ./tenant-rules. Se guardan como usuarios normales
 * (mirror/usuarios + Firebase Auth) para reutilizar login, perfil, invitados,
 * PQRS, etc.; el bloque `inquilino` guarda el arriendo.
 */
@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly users: UsersService,
    private readonly invite: UsersInviteService,
  ) {}

  private safeKey(raw: unknown): string {
    return String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  private async leerUsuario(usuario: string): Promise<any | null> {
    const key = this.safeKey(usuario);
    if (!key) return null;
    const snap = await this.firebase.db().ref(`${MIRROR_USERS}/${key}`).get();
    return snap.exists() ? snap.val() : null;
  }

  /** Lo que ve el propietario de cada inquilino. */
  private toDto(u: any) {
    const d: DatosInquilino = u?.inquilino || {};
    return {
      usuario: String(u.usuario || ''),
      nombre: String(u.nombre || ''),
      documentType: String(u.docType || ''),
      documentNumber: String(u.docNum || ''),
      phone: String(u.phone || ''),
      email: String(u.email || ''),
      placa1: String(u.placa1 || ''),
      placa2: String(u.placa2 || ''),
      parcela: String(u.parcela || ''),
      conjunto: String(u.conjunto || ''),
      tipo: String(d.tipo || 'arriendo'),
      inicio: String(d.inicio || ''),
      fin: String(d.fin || ''),
      pagaAdministracion: d.pagaAdministracion === true,
      puedeReservar: d.puedeReservar === true,
      propietario: String(d.propietario || ''),
      propietarioNombre: String(d.propietarioNombre || ''),
      estado: estadoInquilino(d),
      creadoEn: String(d.creadoEn || ''),
      motivoRechazo: d.aprobacion === 'rechazado' ? String(d.motivoRechazo || '') : '',
      accesoPorEntregar: d.accesoPorEntregar === true,
      retiradoPorAdmin: d.revocado === true && d.revocadoPorAdmin === true,
    };
  }

  /** ¿El conjunto pide aprobar a los inquilinos? (Configuración → Inquilinos; apagado por defecto). */
  async pideAprobacion(conjunto: unknown): Promise<boolean> {
    const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
    if (!n(conjunto)) return false;
    const c = (await this.firebase.liveValues<any>('mirror/conjuntos')).find((x) => n(x?.nombre) === n(conjunto) || n(x?.id) === n(conjunto));
    return c?.inquilinosAprobacion === true;
  }

  /** Lo mismo, a partir del propietario. */
  async pideAprobacionDe(propietario: string): Promise<boolean> {
    return this.pideAprobacion((await this.leerUsuario(propietario))?.conjunto);
  }

  private async guardarDatos(usuario: string, inquilino: DatosInquilino): Promise<void> {
    // null borra el campo en Firebase; aquí se quita para guardar el bloque completo.
    const limpio = Object.fromEntries(Object.entries(inquilino).filter(([, v]) => v !== null && v !== undefined));
    await this.firebase.db().ref(`${MIRROR_USERS}/${this.safeKey(usuario)}`).update({ inquilino: limpio, _fbWrite: true });
  }

  /** Habilita o deshabilita la cuenta en Firebase Auth. */
  private async cuentaActiva(usuario: string, activa: boolean): Promise<void> {
    const key = this.safeKey(usuario);
    try {
      await this.firebase.auth().updateUser(key, { disabled: !activa });
    } catch (e: any) {
      this.logger.warn(`[tenants] no se pudo ${activa ? 'habilitar' : 'deshabilitar'} ${key} en Auth: ${e?.message}`);
    }
  }

  /** Propietario válido (existe y es propietario). */
  private async propietarioValido(propietario: string): Promise<any | { error: string }> {
    const owner = await this.leerUsuario(propietario);
    if (!owner) return { error: 'El propietario no existe.' };
    if (String(owner.rol || '').toLowerCase() !== 'propietario') {
      return { error: 'Solo un propietario puede registrar inquilinos de su unidad.' };
    }
    if (!String(owner.parcela || '').trim()) {
      return { error: 'Primero registra tu unidad (casa o apartamento) en tu perfil, o pídeselo al administrador.' };
    }
    return owner;
  }

  /** Inquilino que pertenece al propietario (o null). */
  private async inquilinoDe(propietario: string, usuario: string): Promise<any | null> {
    const u = await this.leerUsuario(usuario);
    if (!u || !esInquilino(u.rol)) return null;
    if (String(u.inquilino?.propietario || '').toLowerCase() !== String(propietario || '').toLowerCase()) return null;
    return u;
  }

  /** Usuario libre a partir del nombre (únicos en toda la plataforma). */
  private async usuarioLibre(nombre: string): Promise<string> {
    const base =
      String(nombre || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 24) || 'inquilino';
    const existentes = new Set(
      (await this.firebase.liveValues<any>(MIRROR_USERS)).map((u) => String(u?.usuario || '').toLowerCase()),
    );
    if (!existentes.has(base)) return base;
    for (let i = 2; i <= 999; i++) if (!existentes.has(`${base}${i}`)) return `${base}${i}`;
    return `${base}${Date.now()}`;
  }

  /** Inquilinos del propietario, los vigentes primero. */
  async listar(propietario: string): Promise<any[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    const p = String(propietario || '').toLowerCase();
    const orden: Record<string, number> = { rechazado: 0, por_aprobar: 1, activo: 2, programado: 3, vencido: 4, revocado: 5 };
    return conPropietario(await this.firebase.liveValues<any>(MIRROR_USERS))
      .filter((u) => esInquilino(u?.rol) && String(u?.inquilino?.propietario || '').toLowerCase() === p)
      .map((u) => this.toDto(u))
      .sort((a, b) => orden[a.estado] - orden[b.estado] || a.nombre.localeCompare(b.nombre));
  }

  /** `porAdmin`: lo registra la administración, así que queda aprobado. */
  async crear(propietario: string, input: TenantInput, porAdmin = false): Promise<Resultado> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const owner = await this.propietarioValido(propietario);
    if ('error' in owner) return { success: false, message: owner.error };

    const nombre = String(input.nombre || '').trim();
    if (nombre.length < 3) return { success: false, message: 'Escribe el nombre completo del inquilino.' };
    const phone = String(input.phone || '').trim();
    const errorCelular = errorCelularInquilino(phone, input.enviarAcceso);
    if (errorCelular) return { success: false, message: errorCelular };
    const v = validarArriendo(input);
    if ('error' in v) return { success: false, message: v.error };

    const usuario = await this.usuarioLibre(nombre);
    const conjunto = String(owner.conjunto || '');
    const pendiente = !porAdmin && (await this.pideAprobacion(conjunto));
    const creado = await this.users.create({
      usuario,
      nombre,
      rol: ROL_INQUILINO,
      documentType: input.documentType || 'CC',
      documentNumber: String(input.documentNumber || '').trim(),
      phone,
      email: String(input.email || '').trim(),
      conjunto,
      parcela: String(owner.parcela || ''),
      placa1: String(input.placa1 || '').trim().toUpperCase(),
      placa2: String(input.placa2 || '').trim().toUpperCase(),
      fechaIngreso: v.datos.inicio,
      // Correo real solo en el perfil: puede repetirse con otras cuentas.
      authEmailSintetico: true,
    });
    if (!creado.success) return { success: false, message: creado.message || 'No se pudo crear el inquilino.' };

    const datos: DatosInquilino = {
      propietario: String(owner.usuario || propietario),
      propietarioNombre: String(owner.nombre || propietario),
      tipo: 'arriendo',
      ...v.datos,
      revocado: false,
      creadoPor: String(propietario),
      creadoEn: new Date().toISOString(),
      ...(pendiente ? { aprobacion: 'pendiente' as const, enviarAlAprobar: input.enviarAcceso !== false } : porAdmin ? {} : { revisar: true }),
    };
    await this.guardarDatos(usuario, datos);

    if (pendiente) {
      // Sin acceso hasta que lo aprueben: no se envía nada todavía.
      await this.cuentaActiva(usuario, false);
      return { success: true, usuario, pendiente: true, message: 'Enviamos los datos a la administración. Verás la respuesta aquí, en tus inquilinos.' };
    }

    if (input.enviarAcceso !== false) {
      const envio = await this.invite.sendCredentials(usuario, conjunto);
      return {
        success: true,
        usuario,
        message: envio.success
          ? 'Inquilino creado. Le enviamos su acceso por WhatsApp.'
          : `Inquilino creado, pero no se pudo enviar el acceso: ${envio.message || 'WhatsApp no disponible'}. Inténtalo de nuevo con "Enviar acceso".`,
        envioOk: envio.success,
      };
    }

    // Sin WhatsApp: clave temporal aleatoria (cambio obligatorio al entrar) que
    // el propietario le comparte en persona.
    const temp = await this.invite.generateTempAccess(usuario);
    return {
      success: true,
      usuario,
      message: temp.success ? 'Inquilino creado. Compártele sus datos de acceso.' : 'Inquilino creado.',
      credenciales: temp.success && temp.password ? { usuario, password: temp.password, acceso: temp.acceso } : undefined,
    };
  }

  async actualizar(propietario: string, usuario: string, input: TenantInput, porAdmin = false): Promise<Resultado> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const u = await this.inquilinoDe(propietario, usuario);
    if (!u) return { success: false, message: 'Ese inquilino no es de tu unidad.' };

    const prev: DatosInquilino = u.inquilino || {};
    const v = validarArriendo({
      inicio: input.inicio ?? prev.inicio,
      fin: input.fin ?? prev.fin,
      pagaAdministracion: input.pagaAdministracion ?? prev.pagaAdministracion,
      puedeReservar: input.puedeReservar ?? prev.puedeReservar,
    });
    if ('error' in v) return { success: false, message: v.error };
    if (input.nombre !== undefined && String(input.nombre).trim().length < 3) {
      return { success: false, message: 'Escribe el nombre completo del inquilino.' };
    }
    // Al editar el celular es opcional (no se envía acceso); si viene, válido.
    const errorCelular = input.phone !== undefined ? errorCelularInquilino(input.phone, false) : null;
    if (errorCelular) return { success: false, message: errorCelular };

    // Otra persona u otro documento: vuelve a la administración. Las fechas no.
    const otra = !porAdmin && cambioIdentidad({ nombre: u.nombre, documento: u.docNum ?? u.documentNumber }, { nombre: input.nombre, documento: input.documentNumber });
    const perfil = await this.users.update(usuario, {
      nombre: input.nombre !== undefined ? String(input.nombre).trim() : undefined,
      documentType: input.documentType,
      documentNumber: input.documentNumber !== undefined ? String(input.documentNumber).trim() : undefined,
      phone: input.phone !== undefined ? String(input.phone).trim() : undefined,
      email: input.email !== undefined ? String(input.email).trim() : undefined,
      placa1: input.placa1 !== undefined ? String(input.placa1).trim().toUpperCase() : undefined,
      placa2: input.placa2 !== undefined ? String(input.placa2).trim().toUpperCase() : undefined,
      fechaIngreso: v.datos.inicio,
    });
    if (!perfil.success) return perfil;

    const datos: DatosInquilino = { ...prev, ...v.datos };
    const reenvia = !porAdmin && prev.aprobacion === 'rechazado';
    if (reenvia || (otra && prev.aprobacion !== 'pendiente')) {
      if (reenvia || (await this.pideAprobacion(u.conjunto))) {
        Object.assign(datos, { aprobacion: 'pendiente', motivoRechazo: null, revisar: null });
        await this.guardarDatos(usuario, datos);
        await this.cuentaActiva(usuario, false);
        return { success: true, pendiente: true, message: reenvia ? 'Enviamos los datos corregidos a la administración.' : 'Cambiaste la persona o su documento: la administración debe aprobarlo de nuevo.' };
      }
      datos.revisar = true;
    }
    await this.guardarDatos(usuario, datos);
    return { success: true, message: 'Inquilino actualizado.' };
  }

  /** Retira (revocar=true) o devuelve (false) el acceso del inquilino. */
  async setRevocado(propietario: string, usuario: string, revocar: boolean, porAdmin = false): Promise<Resultado> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const u = await this.inquilinoDe(propietario, usuario);
    if (!u) return { success: false, message: 'Ese inquilino no es de tu unidad.' };
    const prev: DatosInquilino = u.inquilino || {};
    if (!revocar && !porAdmin && prev.revocado === true && prev.revocadoPorAdmin === true) {
      return { success: false, message: 'La administración retiró este acceso. Habla con ella para que lo devuelva.' };
    }
    await this.guardarDatos(usuario, {
      ...prev,
      revocado: revocar,
      revocadoPorAdmin: revocar && (porAdmin || prev.revocadoPorAdmin === true) ? true : undefined,
      ...(revocar && porAdmin ? { revisar: null } : {}),
    });
    // Cuenta deshabilitada en Auth: no puede volver a iniciar sesión. Si falta
    // la aprobación, devolver el acceso no la habilita.
    await this.cuentaActiva(usuario, !revocar && !prev.aprobacion);
    if (!revocar && estadoInquilino({ ...(u.inquilino || {}), revocado: false }) === 'vencido') {
      return { success: true, message: 'Acceso devuelto, pero el arriendo ya venció: actualiza la fecha de fin.' };
    }
    return { success: true, message: revocar ? 'Acceso retirado.' : 'Acceso devuelto.' };
  }

  async eliminar(propietario: string, usuario: string): Promise<Resultado> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const u = await this.inquilinoDe(propietario, usuario);
    if (!u) return { success: false, message: 'Ese inquilino no es de tu unidad.' };
    return this.users.remove(usuario);
  }

  /** Reenvía usuario y una contraseña temporal nueva por WhatsApp. */
  async enviarAcceso(propietario: string, usuario: string): Promise<Resultado> {
    const u = await this.inquilinoDe(propietario, usuario);
    if (!u) return { success: false, message: 'Ese inquilino no es de tu unidad.' };
    if (estadoInquilino(u.inquilino) === 'revocado') {
      return { success: false, message: 'Primero devuélvele el acceso al inquilino.' };
    }
    if (u.inquilino?.aprobacion) return { success: false, message: 'La administración aún no lo ha aprobado.' };
    const r = await this.invite.sendCredentials(usuario, String(u.conjunto || ''));
    if (r.success && u.inquilino?.accesoPorEntregar) await this.guardarDatos(usuario, { ...u.inquilino, accesoPorEntregar: null });
    return r;
  }

  /** Aprobado sin WhatsApp: clave temporal para que el propietario se la dé. Una sola vez. */
  async datosAcceso(propietario: string, usuario: string): Promise<Resultado> {
    const u = await this.inquilinoDe(propietario, usuario);
    if (!u) return { success: false, message: 'Ese inquilino no es de tu unidad.' };
    if (u.inquilino?.aprobacion || u.inquilino?.revocado || u.inquilino?.accesoPorEntregar !== true) {
      return { success: false, message: 'Este inquilino no tiene un acceso por entregar.' };
    }
    const temp = await this.invite.generateTempAccess(usuario);
    if (!temp.success || !temp.password) return { success: false, message: temp.message || 'No se pudo generar el acceso.' };
    await this.guardarDatos(usuario, { ...u.inquilino, accesoPorEntregar: null });
    return { success: true, message: 'Compártele sus datos de acceso.', credenciales: { usuario, password: temp.password, acceso: temp.acceso } };
  }

  // ------------------------------------------------ revisión de la administración

  /** Por aprobar y por revisar del conjunto; primero los que llegan antes. */
  async porRevisar(conjunto: string): Promise<{ pideAprobacion: boolean; data: any[] }> {
    const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
    const data = conPropietario(await this.firebase.liveValues<any>(MIRROR_USERS))
      .filter((u) => esInquilino(u?.rol) && n(u.conjunto) === n(conjunto))
      .map((u) => ({ u, estado: estadoInquilino(u.inquilino) }))
      .filter(({ u, estado }) => estado === 'por_aprobar' || (u.inquilino?.revisar === true && (estado === 'activo' || estado === 'programado')))
      .map(({ u }) => ({ ...this.toDto(u), propietarioTelefono: String((u as any).propietarioTelefono || '') }))
      .sort((a, b) => a.inicio.localeCompare(b.inicio) || a.creadoEn.localeCompare(b.creadoEn));
    return { pideAprobacion: await this.pideAprobacion(conjunto), data };
  }

  /** Conjunto del inquilino, para validar permisos ('' si no es inquilino). */
  async conjuntoDe(usuario: string): Promise<string> {
    const u = await this.leerUsuario(usuario);
    if (!u || !esInquilino(u.rol)) return '';
    const dueno = u.inquilino?.propietario ? await this.leerUsuario(String(u.inquilino.propietario)) : null;
    return String(dueno?.conjunto || u.conjunto || '');
  }

  async aprobar(usuario: string): Promise<Resultado> {
    const u = await this.leerUsuario(usuario);
    const prev: DatosInquilino = u?.inquilino || {};
    if (!u || prev.aprobacion !== 'pendiente') return { success: false, message: 'Este inquilino ya no está por aprobar.' };
    const datos: DatosInquilino = { ...prev, aprobacion: null, motivoRechazo: null, revisar: null, enviarAlAprobar: null };
    await this.guardarDatos(usuario, datos);
    await this.cuentaActiva(usuario, prev.revocado !== true);
    // Ya tenía acceso (cambió su documento): conserva su contraseña.
    if (prev.enviarAlAprobar === undefined || prev.enviarAlAprobar === null || prev.revocado) return { success: true, message: `${u.nombre} quedó aprobado.` };
    if (prev.enviarAlAprobar) {
      const envio = await this.invite.sendCredentials(usuario, String(u.conjunto || ''));
      if (envio.success) return { success: true, message: `${u.nombre} quedó aprobado. Le enviamos su acceso por WhatsApp.` };
    }
    await this.guardarDatos(usuario, { ...datos, accesoPorEntregar: true });
    return {
      success: true,
      message: prev.enviarAlAprobar
        ? `${u.nombre} quedó aprobado, pero WhatsApp no pudo enviar el acceso. El propietario puede verlo y dárselo.`
        : `${u.nombre} quedó aprobado. El propietario le da su acceso.`,
    };
  }

  async rechazar(usuario: string, motivoRaw: unknown): Promise<Resultado> {
    const motivo = String(motivoRaw ?? '').trim().slice(0, 300);
    if (motivo.length < 5) return { success: false, message: 'Escribe el motivo: el propietario lo verá.' };
    const u = await this.leerUsuario(usuario);
    if (!u || u.inquilino?.aprobacion !== 'pendiente') return { success: false, message: 'Este inquilino ya no está por aprobar.' };
    await this.guardarDatos(usuario, { ...u.inquilino, aprobacion: 'rechazado', motivoRechazo: motivo });
    return { success: true, message: 'Rechazado. El propietario ve el motivo y puede corregir los datos.' };
  }

  async marcarRevisado(usuario: string): Promise<Resultado> {
    const u = await this.leerUsuario(usuario);
    if (!u || u.inquilino?.revisar !== true) return { success: false, message: 'Este inquilino ya estaba revisado.' };
    await this.guardarDatos(usuario, { ...u.inquilino, revisar: null });
    return { success: true, message: 'Revisado.' };
  }

  /** Resumen del arriendo de un inquilino (para su sesión). null si no lo es. */
  async miArriendo(usuario: string): Promise<ReturnType<typeof resumenParaSesion> | null> {
    const u = await this.leerUsuario(usuario);
    if (!u || !esInquilino(u.rol)) return null;
    // Unidad y nombre del propietario en vivo (el inquilino los hereda).
    const dueno = u.inquilino?.propietario ? await this.leerUsuario(String(u.inquilino.propietario)) : null;
    return resumenParaSesion(dueno ? conPropietario([u, dueno])[0] : u);
  }

  /** Para chequeos rápidos (guards, pagos): datos del inquilino desde la caché. */
  async datosDesdeCache(usuario: string): Promise<any | null> {
    const todos = (await this.firebase.liveVal<Record<string, any>>(MIRROR_USERS)) || {};
    const u = todos[this.safeKey(usuario)];
    return u && esInquilino(u.rol) ? u : null;
  }

  /** ¿El inquilino puede pagar la administración de la cuenta `cuenta` hoy? */
  async puedePagarPor(inquilino: string, cuenta: string): Promise<boolean> {
    return puedePagarPorCuenta(await this.datosDesdeCache(inquilino), cuenta);
  }
}
