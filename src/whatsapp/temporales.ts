/**
 * Mensajes temporales de WhatsApp.
 *
 * Si el chat tiene activados los mensajes temporales y el servicio responde sin
 * indicar la duración, WhatsApp le muestra al usuario "Este mensaje no
 * desaparecerá. Es posible que el remitente esté usando una versión anterior de
 * WhatsApp". Para evitarlo se responde con la misma duración que trae el
 * mensaje entrante (contextInfo.expiration, en segundos).
 */

/** Duración (segundos) de los mensajes temporales del chat según el mensaje entrante; 0 si no son temporales. */
export function expiracionDe(message: any): number {
  if (!message || typeof message !== 'object') return 0;
  const visitar = (m: any, prof: number): number => {
    if (!m || typeof m !== 'object' || prof > 4) return 0;
    const exp = Number(m?.contextInfo?.expiration);
    if (Number.isFinite(exp) && exp > 0) return exp;
    for (const v of Object.values(m)) {
      if (v && typeof v === 'object') {
        const r = visitar(v, prof + 1);
        if (r > 0) return r;
      }
    }
    return 0;
  };
  return visitar(message, 0);
}

/** Recuerda la duración de mensajes temporales por chat (tamaño acotado). */
export class TemporalesPorChat {
  private m = new Map<string, number>();
  constructor(private readonly max = 5000) {}
  anotar(jid: string, segundos: number): void {
    if (!jid) return;
    this.m.delete(jid);
    this.m.set(jid, Math.max(0, Math.floor(segundos || 0)));
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
  /** Duración a usar al enviar a ese chat (undefined si no se sabe o no son temporales). */
  de(...jids: Array<string | null | undefined>): number | undefined {
    for (const j of jids) {
      const v = j ? this.m.get(j) : undefined;
      if (v != null) return v > 0 ? v : undefined;
    }
    return undefined;
  }
}
