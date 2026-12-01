import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from '../firebase/firebase.service';
import { recoverPassword } from '../auth/password.util';
import { claveTemporalAleatoria } from '../auth/clave-temporal.util';
import { conPropietario } from '../tenants/tenant-rules';
import { conflictoLogin, normLoginCon, validarLoginCon } from './login-acceso.rules';
import { usuarioLibre, usuariosConHistorial } from './usuario-unico.rules';
import { mensajeErrorAuth } from './auth-error.rules';

/**
 * CRUD de usuarios contra Firebase (RTDB mirror/usuarios + Firebase Auth).
 * Reemplaza las escrituras del frontend a Google Sheets (addUser/updateUser/
 * deleteUser/getUsuarios). No usa Sheets.
 *
 * - RTDB mirror/usuarios/{username}: perfil (sin contraseña).
 * - Firebase Auth (uid=username): credenciales + custom claims (rol, conjuntoId).
 * - Registros escritos aquí se marcan con `_fbWrite: true` para que la sync
 *   Sheets->RTDB no los pise (ver writeMirrorUsuarios en SyncService).
 *
 * La contraseña llega cifrada (XOR, igual que el frontend) y se descifra con
 * recoverPassword antes de guardarla en Auth.
 */
export interface UserDTO {
  usuario?: string;
  originalUsername?: string;
  email?: string;
  password?: string; // cifrada (XOR) o vacía
  passwordModified?: boolean;
  nombre?: string;
  name?: string;
  rol?: string;
  role?: string;
  documentType?: string;
  docType?: string;
  documentNumber?: string;
  docNum?: string;
  phone?: string;
  conjunto?: string;
  complex?: string;
  parcela?: string;
  tower?: string;
  placa1?: string;
  placa2?: string;
  fechaIngreso?: string;
  conjuntoId?: string;
  /** IDs de etiquetas asignadas al usuario (las gestiona el admin). */
  etiquetas?: string[];
  /**
   * Si true, en Firebase Auth se usa el email SINTÉTICO (username@dominio) en vez
   * del correo real. El correo real se guarda solo en el perfil (`email`), lo que
   * permite que VARIOS usuarios compartan el mismo correo (p. ej. una persona que
   * administra varios conjuntos, cada uno con su propio usuario/contraseña).
   */
  authEmailSintetico?: boolean;
  /** Con qué inicia sesión: documento | correo | usuario (ver login-acceso.rules). */
  loginCon?: string;
}

const MIRROR_USERS = 'mirror/usuarios';
const MIRROR_CONJUNTOS = 'mirror/conjuntos';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);
  private readonly emailDomain: string;

  constructor(
    private readonly firebase: FirebaseService,
    private readonly config: ConfigService,
  ) {
    this.emailDomain = this.config.get<string>('AUTH_EMAIL_DOMAIN', 'gopase.local');
  }

  private safeKey(username: string): string {
    return String(username || '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  /** username -> email sintético (igual que la migración de Auth). */
  private usernameToEmail(username: string): string {
    const local = String(username || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '_');
    return `${local}@${this.emailDomain}`;
  }

  /** Resuelve conjuntoId a partir del valor crudo (id o nombre) usando mirror/conjuntos. */
  private async resolveConjuntoId(rawConjunto: string): Promise<string> {
    const raw = String(rawConjunto || '').trim();
    if (!raw) return '';
    try {
      const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
      const conjuntos = await this.firebase.liveValues<{ id?: string; nombre?: string }>(MIRROR_CONJUNTOS);
      for (const c of conjuntos) {
        if (norm(c.id) === norm(raw) || norm(c.nombre) === norm(raw)) return String(c.id ?? '');
      }
    } catch {
      // sin índice, se deja vacío
    }
    return '';
  }

  /** Lista de usuarios. Si se pasa conjunto, filtra por él (id o nombre crudo). */
  async list(conjunto?: string): Promise<any[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    // Caché en vivo (listener RTDB); los elementos se copian abajo con spread.
    let users = await this.firebase.liveValues<any>(MIRROR_USERS);
    users = conPropietario(users);
    if (conjunto) {
      const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
      users = users.filter((u) => norm(u.conjunto) === norm(conjunto));
    }
    // No exponer marcas internas. Se incluyen alias posicionales dato_n para
    // pantallas que aún leen usuarios por posición (kpi, guests, complexes...).
    return users.map((u) => {
      const { _fbWrite, ...rest } = u;
      return {
        ...rest,
        etiquetas: Array.isArray(rest.etiquetas) ? rest.etiquetas : [],
        dato_1: rest.usuario ?? rest.id ?? '',
        dato_2: rest.email ?? '',
        dato_4: rest.nombre ?? '',
        dato_5: rest.rol ?? '',
        dato_6: rest.docType ?? '',
        dato_7: rest.docNum ?? '',
        dato_8: rest.phone ?? '',
        dato_9: rest.conjunto ?? '',
        dato_10: rest.parcela ?? '',
        dato_11: rest.placa1 ?? '',
        dato_12: rest.placa2 ?? '',
        dato_13: rest.fechaIngreso ?? '',
      };
    });
  }

  /** Construye el objeto de perfil (RTDB) a partir del DTO. */
  private buildProfile(dto: UserDTO, conjuntoId: string): Record<string, any> {
    const usuario = String(dto.usuario || '').trim();
    return {
      id: usuario,
      usuario,
      email: dto.email || '',
      nombre: dto.nombre || dto.name || '',
      rol: dto.rol || dto.role || '',
      docType: dto.documentType || dto.docType || '',
      docNum: dto.documentNumber || dto.docNum || '',
      phone: dto.phone || '',
      conjunto: dto.conjunto || dto.complex || '',
      conjuntoId,
      parcela: dto.tower || dto.parcela || '',
      placa1: dto.placa1 || '',
      placa2: dto.placa2 || '',
      fechaIngreso: dto.fechaIngreso || '',
      etiquetas: Array.isArray(dto.etiquetas) ? dto.etiquetas : [],
      ...(normLoginCon(dto.loginCon) ? { loginCon: normLoginCon(dto.loginCon) } : {}),
      // Fecha de creación (ISO). Solo se escribe al crear; update() no la toca.
      createdAt: new Date().toISOString(),
      _fbWrite: true,
    };
  }

  /**
   * Todos los usuarios que comparten un correo. En el modelo multi-conjunto, una
   * persona tiene un usuario DISTINTO por conjunto (nombre y contraseña propios),
   * y el correo es lo único que los agrupa. Devuelve cada uno con su conjunto.
   */
  async usuariosPorEmail(email: string): Promise<Array<{ usuario: string; conjunto: string; nombre: string; rol: string }>> {
    const target = String(email || '').trim().toLowerCase();
    if (!target || !this.firebase.isEnabled()) return [];
    const all = (await this.firebase.liveVal<Record<string, any>>(MIRROR_USERS)) || {};
    const out: Array<{ usuario: string; conjunto: string; nombre: string; rol: string }> = [];
    for (const key of Object.keys(all)) {
      const u = all[key] || {};
      if (String(u.email || '').trim().toLowerCase() === target) {
        out.push({
          usuario: String(u.usuario || key),
          conjunto: String(u.conjunto || ''),
          nombre: String(u.nombre || ''),
          rol: String(u.rol || ''),
        });
      }
    }
    return out;
  }

  /**
   * Revisa el método de inicio de sesión del perfil: que tenga el dato que
   * necesita y que nadie más del conjunto entre con la misma cédula o correo.
   */
  private async validarAcceso(perfil: any): Promise<string | null> {
    const lc = normLoginCon(perfil?.loginCon);
    if (!lc || lc === 'usuario') return null;
    const falta = validarLoginCon(lc, perfil);
    if (falta) return falta;
    const todos = (await this.firebase.liveVal<Record<string, any>>(MIRROR_USERS)) || {};
    const lista = Object.entries(todos).map(([k, u]) => ({ ...(u as any), usuario: (u as any)?.usuario ?? k }));
    return conflictoLogin(lista, { ...perfil, usuario: String(perfil.usuario || ''), loginCon: lc });
  }

  /**
   * Crea un usuario: perfil en RTDB + cuenta en Firebase Auth.
   * La contraseña llega cifrada; si no sirve (<6), se genera una temporal
   * ALEATORIA (distinta para cada cuenta), se marca mustChangePassword y se
   * devuelve una sola vez en `claveTemporal` para entregarla al usuario. Con
   * `opts.unico`, el usuario final puede llevar sufijo (ver usuarioSinHistorial)
   * y se devuelve en `usuario`.
   */
  async create(
    dto: UserDTO,
    opts: { unico?: boolean; conSesion?: Set<string> } = {},
  ): Promise<{ success: boolean; message?: string; tempPassword?: boolean; claveTemporal?: string; usuario?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const pedido = String(dto.usuario || '').trim();
    if (!pedido) return { success: false, message: 'El usuario (username) es obligatorio.' };

    const db = this.firebase.db();
    const existing = await db.ref(`${MIRROR_USERS}/${this.safeKey(pedido)}`).get();
    if (existing.exists()) return { success: false, message: 'El usuario ya existe.' };

    // Si el usuario perteneció a una cuenta eliminada (quedan pagos, acuerdos,
    // inquilinos o sesiones a su nombre), la cuenta nueva no lo reutiliza: se
    // le asigna el primer sufijo libre para no heredar ese historial (OBS-26).
    // Solo en altas cuyo usuario arma el sistema a partir del nombre (opts.unico).
    const usuario = opts.unico ? await this.usuarioSinHistorial(pedido, opts.conSesion) : pedido;
    if (!usuario) return { success: false, message: 'No se pudo generar un usuario disponible. Cambia el nombre.' };
    dto = { ...dto, usuario };
    const key = this.safeKey(usuario);
    const ref = db.ref(`${MIRROR_USERS}/${key}`);

    const conjuntoId = await this.resolveConjuntoId(dto.conjunto || dto.complex || '');
    const profile = this.buildProfile(dto, conjuntoId);
    const errLogin = await this.validarAcceso(profile);
    if (errLogin) return { success: false, message: errLogin };

    // Contraseña: descifrar la que llega (XOR). Si no sirve, temporal.
    const recovered = recoverPassword(String(dto.password || ''));
    const usaTemp = !recovered || recovered.length < 6;
    const password = usaTemp ? claveTemporalAleatoria() : recovered;
    // Email para Firebase Auth. Si `authEmailSintetico`, se usa username@dominio
    // (así el correo real del perfil puede repetirse entre usuarios). Si no, se
    // respeta el correo que venga (comportamiento histórico para otros flujos).
    const email = dto.authEmailSintetico
      ? this.usernameToEmail(usuario)
      : (dto.email || this.usernameToEmail(usuario));

    try {
      const auth = this.firebase.auth();
      const claims: Record<string, unknown> = { rol: profile.rol, conjuntoId };
      if (usaTemp) claims.mustChangePassword = true;

      // Crear/actualizar en Auth (idempotente por si el uid ya existía en Auth).
      let authExists = false;
      try { await auth.getUser(key); authExists = true; } catch { authExists = false; }
      if (authExists) {
        await auth.updateUser(key, { email, password, displayName: profile.nombre });
      } else {
        await auth.createUser({ uid: key, email, password, displayName: profile.nombre });
      }
      await auth.setCustomUserClaims(key, claims);

      // Perfil en RTDB.
      await ref.set(profile);
      const renombrado = usuario !== pedido;
      return {
        success: true,
        message: renombrado
          ? `Usuario creado como "${usuario}": "${pedido}" perteneció a una cuenta eliminada.`
          : 'Usuario creado.',
        tempPassword: usaTemp,
        ...(usaTemp ? { claveTemporal: password } : {}),
        usuario,
      };
    } catch (err: any) {
      this.logger.error(`[users] create ${key} falló: ${err?.message}`);
      return { success: false, message: mensajeErrorAuth(err, 'No se pudo crear el usuario.') };
    }
  }

  /**
   * El usuario pedido o, si tiene historial de una cuenta eliminada, el primer
   * sufijo libre (ver usuario-unico.rules).
   */
  private async usuarioSinHistorial(pedido: string, conSesion?: Set<string>): Promise<string | null> {
    const [usuarios, pagos, acuerdos] = await Promise.all([
      this.firebase.liveVal<Record<string, any>>(MIRROR_USERS),
      this.firebase.liveVal<Record<string, any>>('mirror/pagos'),
      this.firebase.liveVal<Record<string, any>>('mirror/acuerdos'),
    ]);
    const perfiles = Object.entries(usuarios || {}).map(([k, u]) => ({ ...(u as any), usuario: (u as any)?.usuario ?? k }));
    const existentes = new Set<string>();
    for (const u of perfiles) existentes.add(String(u.usuario).trim().toLowerCase());
    const historial = usuariosConHistorial(
      Object.values(pagos || {}) as any[],
      Object.values(acuerdos || {}) as any[],
      perfiles,
    );
    for (const s of conSesion || []) historial.add(String(s).trim().toLowerCase());
    return usuarioLibre(pedido, existentes, historial);
  }

  /**
   * Actualiza un usuario. `username` en la ruta identifica el registro.
   * Actualiza perfil (RTDB), displayName/claims (Auth) y password si viene y fue
   * modificada (passwordModified + valor cifrado). No permite renombrar el uid.
   */
  async update(username: string, dto: UserDTO): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(username);
    if (!key) return { success: false, message: 'Usuario requerido.' };

    const db = this.firebase.db();
    const ref = db.ref(`${MIRROR_USERS}/${key}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El usuario no existe.' };

    try {
      const prev = snap.val();
      const conjuntoRaw = dto.conjunto || dto.complex;
      const conjuntoId =
        conjuntoRaw !== undefined ? await this.resolveConjuntoId(conjuntoRaw) : prev.conjuntoId || '';

      // Merge por campo (solo los presentes en el DTO).
      const patch: Record<string, any> = { _fbWrite: true };
      const setIf = (field: string, value: any) => {
        if (value !== undefined) patch[field] = value;
      };
      setIf('email', dto.email);
      setIf('nombre', dto.nombre ?? dto.name);
      setIf('rol', dto.rol ?? dto.role);
      setIf('docType', dto.documentType ?? dto.docType);
      setIf('docNum', dto.documentNumber ?? dto.docNum);
      setIf('phone', dto.phone);
      if (conjuntoRaw !== undefined) {
        patch.conjunto = conjuntoRaw;
        patch.conjuntoId = conjuntoId;
      }
      setIf('parcela', dto.tower ?? dto.parcela);
      setIf('placa1', dto.placa1);
      setIf('placa2', dto.placa2);
      setIf('fechaIngreso', dto.fechaIngreso);
      // Etiquetas (array de ids). Solo se tocan si el DTO las incluye.
      if (Array.isArray(dto.etiquetas)) patch.etiquetas = dto.etiquetas;
      if (dto.loginCon !== undefined) {
        const lc = normLoginCon(dto.loginCon);
        if (!lc) return { success: false, message: 'Método de inicio de sesión no válido (cédula, correo o usuario).' };
        patch.loginCon = lc;
      }

      // Con qué entra: valida con los datos resultantes (cambiar la cédula o el
      // correo también puede chocar con otra persona del conjunto).
      const errLogin = await this.validarAcceso({ ...prev, ...patch, usuario: prev.usuario || key });
      if (errLogin) return { success: false, message: errLogin };

      await ref.update(patch);

      // Auth: displayName, claims (rol/conjuntoId) y password si aplica.
      const auth = this.firebase.auth();
      try {
        if (patch.nombre !== undefined) await auth.updateUser(key, { displayName: patch.nombre });
        const record = await auth.getUser(key);
        const claims = { ...(record.customClaims || {}) } as Record<string, any>;
        if (patch.rol !== undefined) claims.rol = patch.rol;
        if (conjuntoRaw !== undefined) claims.conjuntoId = conjuntoId;
        await auth.setCustomUserClaims(key, claims);
      } catch (e: any) {
        this.logger.warn(`[users] update Auth de ${key}: ${e?.message}`);
      }

      // Password solo si fue modificada explícitamente y viene valor.
      if (dto.passwordModified && dto.password) {
        const recovered = recoverPassword(String(dto.password));
        if (recovered && recovered.length >= 6) {
          await auth.updateUser(key, { password: recovered });
        }
      }

      return { success: true, message: 'Usuario actualizado.' };
    } catch (err: any) {
      this.logger.error(`[users] update ${key} falló: ${err?.message}`);
      return { success: false, message: mensajeErrorAuth(err, 'No se pudo actualizar el usuario.') };
    }
  }

  /** Elimina un usuario del RTDB y de Firebase Auth. */
  async remove(username: string): Promise<{ success: boolean; message?: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const key = this.safeKey(username);
    if (!key) return { success: false, message: 'Usuario requerido.' };

    try {
      await this.firebase.db().ref(`${MIRROR_USERS}/${key}`).remove();
      try {
        await this.firebase.auth().deleteUser(key);
      } catch (e: any) {
        // Si no existía en Auth, seguimos: el objetivo (que no exista) se cumple.
        this.logger.warn(`[users] delete Auth de ${key}: ${e?.message}`);
      }
      return { success: true, message: 'Usuario eliminado.' };
    } catch (err: any) {
      this.logger.error(`[users] delete ${key} falló: ${err?.message}`);
      return { success: false, message: mensajeErrorAuth(err, 'No se pudo eliminar el usuario.') };
    }
  }
}
