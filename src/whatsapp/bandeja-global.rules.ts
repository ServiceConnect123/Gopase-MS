// Bandeja del WhatsApp GLOBAL de GoPase: todos los chats privados del número,
// con cada mensaje marcado según quién lo escribió. Así el superadmin los ve
// desde la consola aunque el teléfono vinculado esté apagado.
//
// RTDB:
//   consola/wsp_global/bandeja/meta/{clave}  -> MetaChatBandeja (resumen del chat)
//   consola/wsp_global/bandeja/msgs/{clave}  -> MensajeBandeja[] (últimos MAX_MENSAJES_CHAT)
//
// Funciones puras (sin Firebase) para poder probarlas.

export const BANDEJA_ROOT = 'consola/wsp_global/bandeja';
/** Mensajes que se guardan por chat (los más recientes). */
export const MAX_MENSAJES_CHAT = 200;
/** Chats que lista la consola (los de actividad más reciente). */
export const MAX_CHATS_LISTA = 300;
const MAX_TEXTO = 2000;

/** u = la persona que escribe · a = agente IA · h = persona de GoPase (consola) · s = respuesta automática (accesos, avisos). */
export type AutorBandeja = 'u' | 'a' | 'h' | 's';

export interface MensajeBandeja {
  r: AutorBandeja;
  t: string;
  ts: number;
  /** Traía una imagen (no se guarda la imagen). */
  img?: true;
  /** Usuario de la consola que respondió (solo r = 'h'). */
  por?: string;
}

export interface MetaChatBandeja {
  jid: string;
  telefono: string;
  nombre: string;
  ultimoTs: number;
  ultimo: string;
  ultimoAutor: AutorBandeja;
}

/** Quién atiende el chat ahora. */
export type Atiende = 'agente' | 'persona' | 'espera_persona' | 'apagado' | 'sin_agente';

/** Clave RTDB del chat (igual que agente/pausas y agente/chats). */
export function claveChat(jid: unknown): string {
  return String(jid || '').replace(/[.#$/\[\]]/g, '_');
}

const AUTORES = new Set<AutorBandeja>(['u', 'a', 'h', 's']);

/** Lee lo guardado (arreglo u objeto de RTDB) y descarta lo que no es un mensaje. */
export function normalizarMensajes(v: unknown): MensajeBandeja[] {
  const lista: any[] = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v as object) : [];
  return lista
    .filter((m) => m && typeof m === 'object' && AUTORES.has(m.r) && Number(m.ts) > 0)
    .map((m) => {
      const out: MensajeBandeja = { r: m.r, t: String(m.t ?? ''), ts: Number(m.ts) };
      if (m.img) out.img = true;
      if (m.r === 'h' && m.por) out.por = String(m.por);
      return out;
    });
}

/** Agrega mensajes al final y deja solo los `max` más recientes. */
export function agregarMensajes(prev: unknown, nuevos: MensajeBandeja[], max = MAX_MENSAJES_CHAT): MensajeBandeja[] {
  const limpios = normalizarMensajes(nuevos).map((m) => ({ ...m, t: m.t.slice(0, MAX_TEXTO) }));
  return [...normalizarMensajes(prev), ...limpios].slice(-max);
}

/** Texto corto para la lista de chats. */
export function vistaPrevia(m: Pick<MensajeBandeja, 't' | 'img'>): string {
  const t = String(m.t || '').replace(/\s+/g, ' ').trim();
  if (!t) return m.img ? '📷 Imagen' : '';
  return (m.img ? '📷 ' : '') + (t.length > 120 ? `${t.slice(0, 119)}…` : t);
}

/** Resumen del chat tras un mensaje nuevo. Conserva teléfono y nombre si el nuevo no los trae. */
export function metaTras(prev: any, jid: string, telefono: string, nombre: string, m: MensajeBandeja): MetaChatBandeja {
  const p = prev && typeof prev === 'object' ? prev : {};
  return {
    jid: String(jid || p.jid || ''),
    telefono: String(telefono || '').replace(/\D/g, '') || String(p.telefono || ''),
    nombre: String(nombre || '').trim() || String(p.nombre || ''),
    ultimoTs: Math.max(Number(p.ultimoTs) || 0, m.ts),
    ultimo: vistaPrevia(m),
    ultimoAutor: m.r,
  };
}

/**
 * Quién atiende el chat:
 *  - sin_agente: número no registrado o superadmin (el agente no le responde).
 *  - espera_persona: el agente pasó el caso y nadie ha respondido.
 *  - persona: el agente está en pausa porque atiende una persona.
 *  - apagado: el agente está apagado desde la consola.
 *  - agente: responde el agente.
 */
export function quienAtiende(o: { registrado: boolean; casoAbierto: boolean; pausaHasta: number; agenteActivo: boolean; ahora?: number }): Atiende {
  const ahora = o.ahora ?? Date.now();
  if (!o.registrado) return 'sin_agente';
  if (o.casoAbierto) return 'espera_persona';
  if (o.pausaHasta > ahora) return 'persona';
  if (!o.agenteActivo) return 'apagado';
  return 'agente';
}
