import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { FirebaseService } from '../firebase/firebase.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { frontendUrl } from '../common/app-env';
import { textoAcceso } from '../users/login-acceso.rules';
import { linksInformativos } from '../users/envio-credenciales.rules';
import {
  cuentasPorTelefono,
  enlacePedido,
  estadoToken,
  LinkInfo,
  MAX_PEDIDOS_DIA,
  mensajeAccesos,
  mensajeGrupo,
  problemaClave,
  RESPUESTA_LIMITE_ACCESOS,
  RESPUESTA_NO_REGISTRADO,
  RESPUESTA_SIN_NUMERO,
  ult10,
  VIGENCIA_ACTIVACION_MS,
} from '../users/accesos.rules';

const RAIZ = 'accesos';

/**
 * Entrega de accesos cuando el residente escribe primero al WhatsApp global
 * (ver users/accesos.rules.ts): enlaces de activación de un solo uso, links
 * informativos por conjunto y seguimiento (quién pidió, quién activó).
 */
@Injectable()
export class AccesosService {
  private readonly logger = new Logger(AccesosService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly whatsapp: WhatsappService,
  ) {}

  private key(s: unknown) {
    return String(s ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  private hoy() {
    return new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);
  }

  /** Links informativos del conjunto. */
  async config(conjunto: string): Promise<{ links: LinkInfo[] }> {
    const v = (await this.firebase.db().ref(`${RAIZ}/config/${this.key(conjunto)}`).get()).val() || {};
    return { links: Array.isArray(v.links) ? v.links : [] };
  }

  async guardarConfig(conjunto: string, linksRaw: unknown) {
    const l = linksInformativos(linksRaw);
    if (!l.ok) return { success: false, message: l.message };
    await this.firebase.db().ref(`${RAIZ}/config/${this.key(conjunto)}`).set({ links: l.links, actualizado: new Date().toISOString() });
    return { success: true, links: l.links };
  }

  /** Crea un enlace de activación de un solo uso para una cuenta. */
  async crearEnlace(usuario: string, conjunto: string): Promise<string> {
    const token = randomBytes(24).toString('hex');
    const ahora = Date.now();
    await this.firebase.db().ref(`${RAIZ}/tokens/${token}`).set({ usuario, conjunto, creado: ahora, vence: ahora + VIGENCIA_ACTIVACION_MS, usado: false });
    return `${frontendUrl(process.env.FRONTEND_URL).replace(/\/$/, '')}/activar?t=${token}`;
  }

  /**
   * El residente pidió sus accesos por el WhatsApp global: responde en su chat.
   * Devuelve true si atendió el mensaje (el agente no debe seguir).
   */
  async atenderPedido(m: { chatJid: string; telefono: string; nombre?: string }, usuarios: any[]): Promise<boolean> {
    const responder = (t: string) => this.whatsapp.responderGlobal(m.chatJid, t, m.telefono);
    const tel = ult10(m.telefono);
    if (tel.length < 10) {
      await responder(RESPUESTA_SIN_NUMERO);
      return true;
    }
    const cuentas = cuentasPorTelefono(usuarios, tel);
    if (!cuentas.length) {
      this.logger.log(`[accesos] Pedido de …${tel.slice(-4)}: número no registrado.`);
      await responder(RESPUESTA_NO_REGISTRADO);
      return true;
    }
    // Límite diario por teléfono.
    const refLim = this.firebase.db().ref(`${RAIZ}/limite/${tel}/${this.hoy()}`);
    const n = Number((await refLim.get()).val() || 0);
    if (n >= MAX_PEDIDOS_DIA) {
      await responder(RESPUESTA_LIMITE_ACCESOS);
      return true;
    }
    await refLim.set(n + 1);

    const porUsuario = new Map<string, any>(usuarios.map((u) => [String(u.usuario || ''), u]));
    const bloques = [] as Array<{ cuenta: any; acceso: { etiqueta: string; valor: string }; enlace: string; links: LinkInfo[] }>;
    for (const c of cuentas.slice(0, 5)) {
      const enlace = await this.crearEnlace(c.usuario, c.conjunto);
      const { links } = await this.config(c.conjunto).catch(() => ({ links: [] as LinkInfo[] }));
      bloques.push({ cuenta: c, acceso: textoAcceso({ ...(porUsuario.get(c.usuario) || {}), usuario: c.usuario }), enlace, links });
      await this.firebase.db().ref(`${RAIZ}/seguimiento/${this.key(c.conjunto)}/${this.key(c.usuario)}`).update({ pidio: Date.now() });
    }
    const ok = await responder(mensajeAccesos(cuentas[0].nombre || m.nombre || '', bloques));
    this.logger.log(`[accesos] Accesos ${ok ? 'enviados' : 'NO enviados'} a …${tel.slice(-4)} (${cuentas.length} cuenta(s)).`);
    return true;
  }

  /** Datos que muestra la página de activación. */
  async verToken(token: string) {
    const t = (await this.firebase.db().ref(`${RAIZ}/tokens/${this.key(token)}`).get()).val();
    const e = estadoToken(t);
    if (e !== 'ok') {
      return {
        success: false,
        estado: e,
        message: e === 'usado' ? 'Este enlace ya se usó. Entra con tu clave o pide uno nuevo.' : e === 'vencido' ? 'Este enlace venció. Escribe de nuevo «quiero mis accesos» para recibir otro.' : 'El enlace no es válido.',
      };
    }
    const u = (await this.firebase.db().ref(`mirror/usuarios/${this.key(t.usuario)}`).get()).val() || {};
    const primer = String(u.nombre || '').trim().split(/\s+/)[0];
    return { success: true, nombre: primer, conjunto: String(u.conjunto || t.conjunto || ''), unidad: String(u.parcela || ''), acceso: textoAcceso({ ...u, usuario: t.usuario }) };
  }

  /** Crea la clave con el enlace (una sola vez). */
  async activar(token: string, clave: string) {
    const p = problemaClave(clave);
    if (p) return { success: false, message: p };
    const ref = this.firebase.db().ref(`${RAIZ}/tokens/${this.key(token)}`);
    // Se marca como usado en una transacción: dos clics no activan dos veces.
    let tomado: any = null;
    const tx = await ref.transaction((t: any) => {
      // La primera llamada puede venir sin caché (null): se devuelve igual y
      // Firebase reintenta con el valor real del servidor.
      if (t === null) return null;
      if (estadoToken(t) !== 'ok') return; // aborta
      tomado = t;
      return { ...t, usado: true, usadoEn: Date.now() };
    });
    if (!tx.committed || !tomado) {
      const v = await this.verToken(token);
      return { success: false, message: (v as any).message || 'El enlace no es válido.' };
    }
    const uid = this.key(tomado.usuario);
    try {
      const auth = this.firebase.auth();
      await auth.updateUser(uid, { password: String(clave) });
      const rec = await auth.getUser(uid);
      const claims = { ...(rec.customClaims || {}) } as Record<string, any>;
      delete claims.mustChangePassword;
      await auth.setCustomUserClaims(uid, claims);
    } catch (err: any) {
      // Si no se pudo cambiar la clave, el enlace vuelve a servir.
      await ref.update({ usado: false, usadoEn: null }).catch(() => undefined);
      this.logger.error(`[accesos] activar ${uid}: ${err?.message}`);
      return { success: false, message: 'No se pudo crear la clave. Intenta de nuevo.' };
    }
    await this.firebase.db().ref(`${RAIZ}/seguimiento/${this.key(tomado.conjunto)}/${uid}`).update({ activo: Date.now() }).catch(() => undefined);
    const u = (await this.firebase.db().ref(`mirror/usuarios/${uid}`).get()).val() || {};
    return { success: true, acceso: textoAcceso({ ...u, usuario: tomado.usuario }) };
  }

  /** Número del WhatsApp global (para el enlace wa.me). */
  numeroGlobal(): string {
    return this.whatsapp.numeroGlobal() || String(process.env.GOPASE_WHATSAPP_NUMERO || '').replace(/\D/g, '');
  }

  /** Kit de la administración: enlace, mensaje para el grupo, links y seguimiento. */
  async kit(conjunto: string, usuariosConjunto: any[], conSesion: Set<string>) {
    const numero = this.numeroGlobal();
    const enlace = enlacePedido(numero);
    const seg = (await this.firebase.db().ref(`${RAIZ}/seguimiento/${this.key(conjunto)}`).get()).val() || {};
    const residentes = usuariosConjunto
      .filter((u) => ['propietario', 'inquilino', 'vigilante'].includes(String(u.rol || u.dato_5 || '').toLowerCase()))
      .map((u) => {
        const usuario = String(u.usuario || u.dato_1 || '');
        const s = seg[this.key(usuario)] || {};
        return {
          usuario,
          nombre: String(u.nombre || u.dato_4 || usuario),
          unidad: String(u.parcela || ''),
          tieneTelefono: ult10(u.phone || u.dato_8).length >= 10,
          pidio: Number(s.pidio) || 0,
          activo: Number(s.activo) || 0,
          entro: conSesion.has(usuario.toLowerCase()),
        };
      });
    return {
      success: true,
      numeroGlobal: numero,
      globalListo: this.whatsapp.isReady(null),
      enlace,
      mensajeGrupo: enlace ? mensajeGrupo(conjunto, enlace) : '',
      links: (await this.config(conjunto)).links,
      residentes,
    };
  }
}
