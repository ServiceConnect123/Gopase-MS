import { ForbiddenException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { enviosAutomaticosActivos } from '../common/envios-wsp';
import { Cron } from '@nestjs/schedule';
import { FirebaseService } from '../firebase/firebase.service';
import { DriveService } from '../drive/drive.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { conjuntoPropioDelRequest } from '../auth/conjunto-scope';
import {
  DIAS_CIERRE_AUTO,
  ETIQUETA_ESTADO,
  EstadoCaso,
  LIMITES,
  accionAdmin,
  bytesDeBase64,
  codigoCaso,
  debeCerrarse,
  estadoTrasMensaje,
  marcasDeEstado,
  normEstado,
  normPrioridad,
  normTipo,
  puedeEscribir,
  textoCambioEstado,
  tipoEvidencia,
  validarNuevo,
  venceRespuesta,
  vistaAdmin,
} from './soporte.rules';

/**
 * Soporte de GoPase: el administrador de un conjunto abre un caso con evidencia
 * y el equipo de soporte (superAdmin) lo atiende desde la consola.
 *
 * RTDB:
 *   soporte/seq              contador para el número visible (SOP-0001…)
 *   soporte/casos/{id}       el caso: datos, estado, evidencia, mensajes e historial
 *
 * Los mensajes con `interno: true` son notas del equipo de soporte: nunca se
 * entregan al admin (ver `vistaAdmin`).
 */
const RAIZ = 'soporte/casos';

type Res<T = Record<string, unknown>> = ({ success: true } & T) | { success: false; message: string };

interface Quien {
  uid: string;
  rol: string;
  nombre: string;
  telefono: string;
  esSoporte: boolean;
}

@Injectable()
export class SoporteService {
  private readonly logger = new Logger(SoporteService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly drive: DriveService,
    private readonly whatsapp: WhatsappService,
  ) {}

  // ------------------------------------------------------------ utilidades
  private safeKey(raw: unknown): string {
    return String(raw ?? '').trim().replace(/[.#$/\[\]]/g, '_');
  }

  private ref(id: string) {
    return this.firebase.db().ref(`${RAIZ}/${this.safeKey(id)}`);
  }

  /** Quién hace el request (perfil de mirror/usuarios). Falla cerrado sin sesión. */
  async quien(req: any): Promise<Quien> {
    const user = req?.user;
    if (!user?.sub) throw new UnauthorizedException('Inicia sesión para usar soporte.');
    const uid = String(user.sub);
    const rol = String(user.rol || '');
    let perfil: any = null;
    try {
      const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
      perfil = usuarios[this.safeKey(uid)] || null;
    } catch {
      /* sin perfil: se usa el uid */
    }
    return {
      uid,
      rol,
      nombre: String(perfil?.nombre || perfil?.name || uid),
      telefono: String(perfil?.phone || perfil?.telefono || '').replace(/\D/g, ''),
      esSoporte: rol.toLowerCase() === 'superadmin',
    };
  }

  /**
   * Conjunto sobre el que opera el admin: el pedido solo si es el suyo. Si el
   * perfil no tiene conjunto, el guard de membresía no bloquea; aquí sí se
   * limita al conjunto propio (perfil o token).
   */
  private async conjuntoDe(req: any, pedido?: string): Promise<string> {
    const propio = await conjuntoPropioDelRequest(req, this.firebase);
    const p = String(pedido || '').trim();
    if (propio === null) return p; // superAdmin
    if (p && p.toLowerCase() === propio.toLowerCase()) return p;
    const idToken = String(req?.user?.conjuntoId || '').trim();
    if (p && idToken && p.toLowerCase() === idToken.toLowerCase()) return p;
    return propio;
  }

  /** Solo el admin del conjunto (o soporte) usa el módulo desde la app. */
  private exigirAdmin(q: Quien) {
    const r = q.rol.toLowerCase();
    if (r !== 'admin' && r !== 'superadmin') throw new ForbiddenException('Solo el administrador del conjunto puede abrir casos de soporte.');
  }

  /** Normaliza un caso guardado: mensajes, evidencia e historial como arrays ordenados. */
  private normalizar(raw: any): any {
    const lista = (m: any) =>
      Object.entries(m && typeof m === 'object' ? m : {})
        .map(([k, v]: [string, any]) => ({ ...(v || {}), id: String(v?.id ?? k) }))
        .sort((a: any, b: any) => String(a.fecha || '').localeCompare(String(b.fecha || '')));
    return {
      ...raw,
      estado: normEstado(raw?.estado),
      tipo: normTipo(raw?.tipo),
      prioridad: normPrioridad(raw?.prioridad),
      mensajes: lista(raw?.mensajes),
      evidencia: lista(raw?.evidencia),
      historial: lista(raw?.historial),
      relacionados: Array.isArray(raw?.relacionados) ? raw.relacionados : [],
      noLeidosAdmin: Number(raw?.noLeidosAdmin) || 0,
      noLeidosSoporte: Number(raw?.noLeidosSoporte) || 0,
    };
  }

  /** Lee el caso y comprueba que el usuario puede verlo. */
  private async cargar(id: string, q: Quien, req: any): Promise<any> {
    const snap = await this.ref(id).get();
    if (!snap.exists()) throw new NotFoundException('El caso no existe.');
    const caso = this.normalizar(snap.val() || {});
    if (!q.esSoporte) {
      const propio = await conjuntoPropioDelRequest(req, this.firebase);
      const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
      if (propio !== null && n(propio) !== n(caso.conjunto) && n(propio) !== n(caso.conjuntoId)) {
        throw new ForbiddenException('No tienes acceso a ese caso.');
      }
    }
    return caso;
  }

  private async historial(id: string, texto: string, por: string, estado?: EstadoCaso) {
    const nodo = this.ref(id).child('historial').push();
    await nodo.set({ id: nodo.key, fecha: new Date().toISOString(), texto, por, ...(estado ? { estado } : {}) });
  }

  // ------------------------------------------------------------ avisos
  private telefonosSoporte(): string[] {
    return String(process.env.SOPORTE_WSP_TELEFONOS || '')
      .split(',')
      .map((t) => t.replace(/\D/g, ''))
      .filter((t) => t.length >= 10);
  }

  private async avisarAdmin(caso: any, texto: string) {
    // El caso se sigue en GoPase › Soporte; no se avisa por WhatsApp al admin.
    if (!enviosAutomaticosActivos()) return;
    const tel = String(caso.creadorTelefono || '').replace(/\D/g, '');
    if (!tel) return;
    await this.whatsapp
      .sendMessage(tel, `🛟 *Soporte GoPase · ${caso.codigo}*\n${texto}\n\nRespóndelo en GoPase › Soporte.`, caso.conjunto, 'gopase')
      .catch((e) => this.logger.warn(`[soporte] aviso al admin no enviado (${caso.codigo}): ${e?.message}`));
  }

  private async avisarSoporte(caso: any, texto: string) {
    for (const tel of this.telefonosSoporte()) {
      await this.whatsapp
        .sendMessage(tel, `🛟 *${caso.codigo} · ${caso.conjunto}*\n${texto}`, null, 'gopase')
        .catch((e) => this.logger.warn(`[soporte] aviso a soporte no enviado (${caso.codigo}): ${e?.message}`));
    }
  }

  // ------------------------------------------------------------ admin del conjunto
  async listarAdmin(req: any, conjuntoPedido?: string) {
    const q = await this.quien(req);
    this.exigirAdmin(q);
    const conjunto = await this.conjuntoDe(req, conjuntoPedido);
    if (!conjunto) return { success: true, data: [] };
    const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
    // El conjunto puede venir por nombre (con otra capitalización) o por id: se filtra en memoria.
    const todo = await this.firebase.db().ref(RAIZ).get();
    const items = (Object.values(todo.exists() ? todo.val() : {}) as any[]).filter(
      (c) => n(c.conjunto) === n(conjunto) || (!!c.conjuntoId && n(c.conjuntoId) === n(conjunto)),
    );
    const data = items
      .map((c) => vistaAdmin(this.normalizar(c)))
      .sort((a: any, b: any) => String(b.actualizadoEn || '').localeCompare(String(a.actualizadoEn || '')));
    return { success: true, data };
  }

  async verAdmin(id: string, req: any) {
    const q = await this.quien(req);
    this.exigirAdmin(q);
    const caso = await this.cargar(id, q, req);
    return { success: true, data: q.esSoporte ? caso : vistaAdmin(caso) };
  }

  async crear(dto: any, req: any): Promise<Res<{ id: string; codigo: string }>> {
    if (!this.firebase.isEnabled()) return { success: false, message: 'Servicio no disponible.' };
    const q = await this.quien(req);
    this.exigirAdmin(q);
    const error = validarNuevo(dto);
    if (error) return { success: false, message: error };
    const conjunto = await this.conjuntoDe(req, dto?.conjunto);
    if (!conjunto) return { success: false, message: 'No sé de qué conjunto es el caso.' };

    const seq = await this.firebase.db().ref('soporte/seq').transaction((n: any) => (Number(n) || 0) + 1);
    const numero = Number(seq?.snapshot?.val()) || Date.now();
    const codigo = codigoCaso(numero);
    const id = String(numero);
    const ahora = new Date().toISOString();
    const prioridad = normPrioridad(dto?.prioridad);
    const relacionados = (Array.isArray(dto?.relacionados) ? dto.relacionados : [])
      .slice(0, 10)
      .map((r: any) => ({ tipo: String(r?.tipo || 'otro').slice(0, 20), id: String(r?.id || '').slice(0, 80), etiqueta: String(r?.etiqueta || '').slice(0, 120) }))
      .filter((r: any) => r.etiqueta);
    const caso = {
      id,
      codigo,
      numero,
      conjunto,
      conjuntoId: String(req?.user?.conjuntoId || dto?.conjuntoId || ''),
      creador: q.uid,
      creadorNombre: q.nombre,
      creadorTelefono: q.telefono,
      tipo: normTipo(dto?.tipo),
      modulo: String(dto?.modulo || 'Otro').slice(0, 60),
      desde: /^\d{4}-\d{2}-\d{2}$/.test(String(dto?.desde || '')) ? String(dto.desde) : '',
      prioridad,
      asunto: String(dto.asunto).trim(),
      descripcion: String(dto.descripcion).trim(),
      relacionados,
      autorizaAcceso: dto?.autorizaAcceso === true,
      estado: 'abierto',
      atiende: null,
      creadoEn: ahora,
      actualizadoEn: ahora,
      venceRespuestaEn: venceRespuesta(ahora, prioridad),
      primeraRespuestaEn: null,
      noLeidosAdmin: 0,
      noLeidosSoporte: 1,
    };
    try {
      await this.ref(id).set(caso);
      await this.historial(id, `${q.nombre} abrió el caso`, q.uid, 'abierto');
    } catch (err: any) {
      this.logger.error(`[soporte] crear falló: ${err?.message}`);
      return { success: false, message: 'No se pudo crear el caso. Inténtalo de nuevo.' };
    }
    void this.avisarSoporte(caso, `Nuevo caso (${prioridad}) de ${q.nombre}: ${caso.asunto}`);
    void this.avisarAdmin(caso, `Recibimos tu caso «${caso.asunto}». Te avisaremos por aquí cuando soporte responda.`);
    return { success: true, id, codigo };
  }

  /** Sube un archivo de evidencia (foto o PDF) a Drive y lo agrega al caso. */
  async agregarEvidencia(id: string, dto: any, req: any): Promise<Res<{ evidencia: any }>> {
    const q = await this.quien(req);
    if (!q.esSoporte) this.exigirAdmin(q);
    const caso = await this.cargar(id, q, req);
    const puede = puedeEscribir(caso.estado);
    if (!puede.ok) return { success: false, message: puede.message };
    const nombre = String(dto?.nombre || `evidencia_${Date.now()}`).replace(/[^\w.\- ]+/g, '_').slice(0, 100);
    const base64 = String(dto?.base64 || '');
    const tipo = tipoEvidencia(nombre, dto?.mimeType);
    if (!base64) return { success: false, message: 'El archivo está vacío.' };
    if (!tipo) return { success: false, message: 'Solo se aceptan fotos o PDF.' };
    if (bytesDeBase64(base64) > LIMITES.bytesArchivo) return { success: false, message: 'El archivo supera 8 MB.' };
    if (caso.evidencia.length >= LIMITES.evidencias) return { success: false, message: `El caso ya tiene ${LIMITES.evidencias} archivos.` };

    const mime = tipo === 'pdf' ? 'application/pdf' : String(dto?.mimeType || 'image/jpeg');
    const subida = await this.drive.uploadImage(base64, `${caso.codigo}_${nombre}`, '', mime, 'GoPase Soporte').catch(() => ({ success: false }) as any);
    if (!subida?.success) return { success: false, message: subida?.message || 'No se pudo subir el archivo.' };
    const nodo = this.ref(id).child('evidencia').push();
    const evidencia = {
      id: nodo.key,
      nombre,
      tipo,
      url: subida.fileUrl || subida.directLink || '',
      directLink: subida.directLink || '',
      subidoPor: q.uid,
      subidoPorNombre: q.nombre,
      deSoporte: q.esSoporte,
      fecha: new Date().toISOString(),
    };
    await nodo.set(evidencia);
    await this.ref(id).child('actualizadoEn').set(evidencia.fecha);
    return { success: true, evidencia };
  }

  /** Mensaje del admin. Reabre el caso si estaba resuelto o esperando su respuesta. */
  async mensajeAdmin(id: string, dto: any, req: any): Promise<Res> {
    const q = await this.quien(req);
    this.exigirAdmin(q);
    const caso = await this.cargar(id, q, req);
    return this.escribir(caso, q, { texto: dto?.texto, adjuntos: dto?.adjuntos, interno: false, accion: null }, 'admin');
  }

  async accionAdmin(id: string, accion: 'confirmar' | 'reabrir', req: any): Promise<Res<{ estado: EstadoCaso }>> {
    const q = await this.quien(req);
    this.exigirAdmin(q);
    const caso = await this.cargar(id, q, req);
    const r = accionAdmin(caso.estado, accion);
    if (!r.ok) return { success: false, message: r.message };
    if (accion === 'reabrir' && caso.estado === 'cerrado' && caso.cerradoEn && Date.now() - Date.parse(caso.cerradoEn) > DIAS_CIERRE_AUTO * 86_400_000) {
      return { success: false, message: 'Este caso se cerró hace más de 5 días. Abre uno nuevo.' };
    }
    await this.cambiarEstado(caso, r.estado, q, accion === 'confirmar' ? `${q.nombre} confirmó la solución y cerró el caso` : `${q.nombre} reabrió el caso`);
    if (accion === 'reabrir') {
      await this.ref(caso.id).child('noLeidosSoporte').set(caso.noLeidosSoporte + 1);
      void this.avisarSoporte(caso, `${q.nombre} reabrió el caso: ${caso.asunto}`);
    }
    return { success: true, estado: r.estado };
  }

  async marcarLeido(id: string, req: any): Promise<Res> {
    const q = await this.quien(req);
    if (!q.esSoporte) this.exigirAdmin(q);
    const caso = await this.cargar(id, q, req);
    await this.ref(caso.id).child(q.esSoporte ? 'noLeidosSoporte' : 'noLeidosAdmin').set(0);
    return { success: true };
  }

  // ------------------------------------------------------------ soporte (superAdmin)
  async listarSoporte(filtros: { estado?: string; conjunto?: string }) {
    const snap = await this.firebase.db().ref(RAIZ).get();
    const n = (s: unknown) => String(s ?? '').trim().toLowerCase();
    let data = (Object.values(snap.exists() ? snap.val() : {}) as any[]).map((c) => this.normalizar(c));
    if (filtros.conjunto) data = data.filter((c) => n(c.conjunto) === n(filtros.conjunto));
    if (filtros.estado === 'activos') data = data.filter((c) => c.estado !== 'cerrado' && c.estado !== 'resuelto');
    else if (filtros.estado && filtros.estado !== 'todos') data = data.filter((c) => c.estado === normEstado(filtros.estado));
    // Sin la conversación completa en el listado (se pide al abrir el caso).
    const ligeros = data
      .map(({ mensajes, historial, ...c }: any) => ({ ...c, ultimoMensaje: mensajes[mensajes.length - 1] || null, totalMensajes: mensajes.length }))
      .sort((a: any, b: any) => String(b.actualizadoEn || '').localeCompare(String(a.actualizadoEn || '')));
    return { success: true, data: ligeros };
  }

  async verSoporte(id: string, req: any) {
    const q = await this.quien(req);
    return { success: true, data: await this.cargar(id, q, req) };
  }

  /** Respuesta o nota interna de soporte, con acción opcional (pedir información / resolver). */
  async mensajeSoporte(id: string, dto: any, req: any): Promise<Res> {
    const q = await this.quien(req);
    const caso = await this.cargar(id, q, req);
    const accion = dto?.accion === 'pedir_info' || dto?.accion === 'resolver' ? dto.accion : null;
    return this.escribir(caso, q, { texto: dto?.texto, adjuntos: dto?.adjuntos, interno: dto?.interno === true, accion }, 'soporte');
  }

  /** Cambia estado, prioridad o responsable desde la consola. */
  async actualizarSoporte(id: string, dto: any, req: any): Promise<Res> {
    const q = await this.quien(req);
    const caso = await this.cargar(id, q, req);
    const cambios: Record<string, any> = {};
    const ahora = new Date().toISOString();
    if (dto?.prioridad && normPrioridad(dto.prioridad) !== caso.prioridad) {
      const p = normPrioridad(dto.prioridad);
      cambios.prioridad = p;
      if (!caso.primeraRespuestaEn) cambios.venceRespuestaEn = venceRespuesta(caso.creadoEn, p);
      await this.historial(caso.id, `${q.nombre} cambió la prioridad a ${p}`, q.uid);
    }
    if (dto && 'atiende' in dto) {
      const a = dto.atiende && dto.atiende.usuario ? { usuario: String(dto.atiende.usuario), nombre: String(dto.atiende.nombre || dto.atiende.usuario) } : null;
      if ((a?.usuario || null) !== (caso.atiende?.usuario || null)) {
        cambios.atiende = a;
        await this.historial(caso.id, a ? `${a.nombre} atiende el caso` : `${q.nombre} dejó el caso sin asignar`, q.uid);
      }
    }
    if (Object.keys(cambios).length) await this.ref(caso.id).update({ ...cambios, actualizadoEn: ahora });
    if (dto?.estado && normEstado(dto.estado) !== caso.estado) {
      const nuevo = normEstado(dto.estado);
      await this.cambiarEstado({ ...caso, ...cambios }, nuevo, q, textoCambioEstado(nuevo, q.nombre));
      await this.ref(caso.id).child('noLeidosAdmin').set(caso.noLeidosAdmin + 1);
      void this.avisarAdmin(caso, `Tu caso «${caso.asunto}» ahora está: *${ETIQUETA_ESTADO[nuevo]}*.`);
    }
    return { success: true };
  }

  /** Personas de soporte (superAdmin) para asignar casos. */
  async agentes() {
    const usuarios = await this.firebase.liveValues<any>('mirror/usuarios').catch(() => [] as any[]);
    const data = usuarios
      .filter((u) => String(u?.rol || '').toLowerCase() === 'superadmin')
      .map((u) => ({ usuario: String(u.usuario || u.username || u.uid || ''), nombre: String(u.nombre || u.name || u.usuario || '') }))
      .filter((u) => u.usuario);
    return { success: true, data };
  }

  // ------------------------------------------------------------ comunes
  private async escribir(
    caso: any,
    q: Quien,
    m: { texto: unknown; adjuntos?: unknown; interno: boolean; accion: 'pedir_info' | 'resolver' | null },
    quien: 'admin' | 'soporte',
  ): Promise<Res> {
    const puede = puedeEscribir(caso.estado);
    if (!puede.ok) return { success: false, message: puede.message };
    const texto = String(m.texto ?? '').trim();
    if (!texto) return { success: false, message: 'Escribe un mensaje.' };
    if (texto.length > LIMITES.mensaje) return { success: false, message: `El mensaje puede tener hasta ${LIMITES.mensaje} caracteres.` };
    const idsEvidencia = new Set(caso.evidencia.map((e: any) => e.id));
    const adjuntos = (Array.isArray(m.adjuntos) ? m.adjuntos : []).map(String).filter((a: string) => idsEvidencia.has(a)).slice(0, 10);

    const ahora = new Date().toISOString();
    const nodo = this.ref(caso.id).child('mensajes').push();
    await nodo.set({
      id: nodo.key,
      autor: q.uid,
      autorNombre: q.nombre,
      rol: quien,
      interno: quien === 'soporte' && m.interno,
      texto,
      adjuntos,
      fecha: ahora,
    });

    const cambios: Record<string, any> = { actualizadoEn: ahora };
    if (quien === 'soporte' && !m.interno) {
      cambios.noLeidosAdmin = caso.noLeidosAdmin + 1;
      if (!caso.primeraRespuestaEn) cambios.primeraRespuestaEn = ahora;
      if (!caso.atiende) {
        cambios.atiende = { usuario: q.uid, nombre: q.nombre };
        await this.historial(caso.id, `${q.nombre} tomó el caso`, q.uid);
      }
    }
    if (quien === 'admin') cambios.noLeidosSoporte = caso.noLeidosSoporte + 1;
    await this.ref(caso.id).update(cambios);

    const nuevo = estadoTrasMensaje(caso.estado, quien, { interno: m.interno, accion: m.accion });
    if (nuevo !== caso.estado) {
      const texto = quien === 'admin' ? `${q.nombre} respondió · vuelve a En revisión` : textoCambioEstado(nuevo, q.nombre);
      await this.cambiarEstado(caso, nuevo, q, texto);
    }

    if (quien === 'soporte' && !m.interno) {
      const extra = nuevo === 'espera' ? '\n\nSoporte necesita tu respuesta para seguir.' : nuevo === 'resuelto' ? '\n\nSi quedó resuelto, confírmalo; si no, respóndenos y lo reabrimos.' : '';
      void this.avisarAdmin(caso, `${q.nombre} respondió: «${texto.slice(0, 300)}»${extra}`);
    }
    if (quien === 'admin') void this.avisarSoporte(caso, `${q.nombre} respondió: «${texto.slice(0, 300)}»`);
    return { success: true };
  }

  private async cambiarEstado(caso: any, nuevo: EstadoCaso, q: Quien | null, texto: string) {
    const ahora = new Date().toISOString();
    await this.ref(caso.id).update({ estado: nuevo, actualizadoEn: ahora, ...marcasDeEstado(nuevo, ahora) });
    await this.historial(caso.id, texto, q?.uid || 'sistema', nuevo);
  }

  /** Cierra los casos resueltos sin confirmar o esperando al admin por más de 5 días. */
  @Cron(process.env.SOPORTE_CRON || '17 * * * *')
  async cierreAutomatico(): Promise<number> {
    if (!this.firebase.isEnabled()) return 0;
    let cerrados = 0;
    try {
      const snap = await this.firebase.db().ref(RAIZ).get();
      const ahora = Date.now();
      for (const raw of Object.values(snap.exists() ? snap.val() : {}) as any[]) {
        if (!debeCerrarse(raw, ahora)) continue;
        const caso = this.normalizar(raw);
        const motivo = caso.estado === 'resuelto' ? 'sin confirmación del administrador' : 'sin respuesta del administrador';
        await this.cambiarEstado(caso, 'cerrado', null, `Cerrado automáticamente: ${DIAS_CIERRE_AUTO} días ${motivo}`);
        cerrados++;
      }
    } catch (e: any) {
      this.logger.warn(`[soporte] cierre automático falló: ${e?.message}`);
    }
    if (cerrados) this.logger.log(`[soporte] ${cerrados} caso(s) cerrados automáticamente.`);
    return cerrados;
  }
}
