import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from '../firebase/firebase.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { AuthLoginService } from '../auth/auth-login.service';
import { candidatosLogin } from '../users/login-acceso.rules';
import { validatePasswordPolicy } from '../auth/password-policy.util';
import {
  MENSAJE_VERIFICACION, RESPUESTA_SOLICITUD, Recuperacion, VIGENCIA_MS,
  generarCodigo, hashCodigo, puedeEnviar, textoCodigo, verificar,
} from './recuperar.rules';

const RUTA = 'mirror/recuperaciones';

@Injectable()
export class RecuperarService {
  private readonly logger = new Logger(RecuperarService.name);
  private readonly secreto: string;

  constructor(
    private readonly firebase: FirebaseService,
    private readonly whatsapp: WhatsappService,
    private readonly login: AuthLoginService,
    config: ConfigService,
  ) {
    this.secreto = config.get<string>('JWT_SECRET', 'gopase-dev-secret-change-me');
  }

  private safeKey(s: string) { return String(s || '').trim().replace(/[.#$/\[\]]/g, '_'); }

  /** La única cuenta activa que corresponde a lo escrito (usuario, cédula o correo). */
  private async cuentaDe(escrito: string): Promise<{ usuario: string; perfil: any } | null> {
    const t = String(escrito || '').trim();
    if (!t) return null;
    const usuarios = ((await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {}) as Record<string, any>;
    const uids = new Set<string>();
    for (const k of [this.safeKey(t), this.safeKey(t).toLowerCase()]) if (usuarios[k]) uids.add(k);
    candidatosLogin(usuarios, t).forEach((u) => uids.add(u));
    if (uids.size !== 1) return null; // ninguna o ambigua: no se adivina
    const usuario = [...uids][0];
    try {
      const rec = await this.firebase.auth().getUser(usuario);
      if (rec.disabled) return null; // acceso retirado (p. ej. arriendo terminado)
    } catch {
      return null;
    }
    return { usuario, perfil: usuarios[usuario] };
  }

  private ref(usuario: string) { return this.firebase.db().ref(`${RUTA}/${this.safeKey(usuario)}`); }

  async solicitar(escrito: string): Promise<{ success: boolean; message: string }> {
    const generica = { success: true, message: RESPUESTA_SOLICITUD };
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible. Intenta más tarde.' };
    const cuenta = await this.cuentaDe(escrito);
    const tel = String(cuenta?.perfil?.phone || '').replace(/\D/g, '');
    if (!cuenta || tel.length < 7 || /^0+$/.test(tel)) {
      this.logger.warn(`[recuperar] sin cuenta única o sin WhatsApp para «${String(escrito).slice(0, 3)}…»`);
      return generica;
    }
    const ahora = Date.now();
    const prev = ((await this.ref(cuenta.usuario).get()).val() || null) as Recuperacion | null;
    const cupo = puedeEnviar(prev, ahora);
    if (!cupo.ok) return { success: false, message: 'Ya pediste varios códigos. Espera una hora e inténtalo de nuevo, o pídele a la administración que te reenvíe tus accesos.' };
    const codigo = generarCodigo();
    const conjunto = String(cuenta.perfil?.conjunto || '');
    // Mensaje de acceso: sale por el número global de GoPase (si está caído, por el del conjunto).
    const ok = await this.whatsapp.sendMessage(tel, textoCodigo(cuenta.perfil?.nombre, codigo), conjunto, 'gopase').catch(() => false);
    if (!ok) {
      this.logger.warn(`[recuperar] no salió el WhatsApp de ${cuenta.usuario}`);
      return { success: false, message: 'No pudimos enviar el código por WhatsApp ahora. Pídele a la administración que te reenvíe tus accesos.' };
    }
    await this.ref(cuenta.usuario).set({
      hash: hashCodigo(codigo, cuenta.usuario, this.secreto),
      expira: ahora + VIGENCIA_MS,
      intentos: 0,
      envios: [...cupo.envios, ahora],
      _fbWrite: true,
    });
    this.logger.log(`[recuperar] código enviado a ${cuenta.usuario}`);
    return generica;
  }

  async confirmar(escrito: string, codigo: string, nueva: string): Promise<{ success: boolean; message: string }> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible. Intenta más tarde.' };
    const errClave = validatePasswordPolicy(nueva);
    if (errClave) return { success: false, message: errClave };
    const cuenta = await this.cuentaDe(escrito);
    if (!cuenta) return { success: false, message: MENSAJE_VERIFICACION.sin_codigo };
    const ref = this.ref(cuenta.usuario);
    const prev = ((await ref.get()).val() || null) as Recuperacion | null;
    const v = verificar(prev, codigo, cuenta.usuario, this.secreto, Date.now());
    if (v !== 'ok') {
      if (v === 'incorrecto') await ref.update({ intentos: Number(prev?.intentos || 0) + 1, _fbWrite: true });
      return { success: false, message: MENSAJE_VERIFICACION[v] };
    }
    const r = await this.login.setPassword(cuenta.usuario, nueva);
    if (!r.success) return { success: false, message: r.message || 'No se pudo cambiar la contraseña.' };
    await ref.update({ hash: '', expira: 0, intentos: 0, _fbWrite: true });
    this.logger.log(`[recuperar] contraseña cambiada por ${cuenta.usuario}`);
    return { success: true, message: 'Listo. Ya puedes entrar con tu nueva contraseña.' };
  }
}
