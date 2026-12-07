/**
 * Ritmo "humano" de las respuestas del agente en WhatsApp: cuánto tarda en
 * "escribir" cada mensaje y cómo se parte una respuesta larga en burbujas.
 * Reglas puras para poder probarlas.
 */

/** Tiempo base antes de cualquier respuesta (leer y empezar a escribir). */
export const ESCRITURA_BASE_MS = 1_200;
/** Ritmo de escritura: ~30 ms por carácter (una persona rápida en el celular). */
export const ESCRITURA_MS_POR_CARACTER = 30;
/** Nadie espera más de esto mirando "escribiendo…". */
export const ESCRITURA_MAX_MS = 7_000;
/** Pausa entre dos burbujas seguidas. */
export const PAUSA_ENTRE_BURBUJAS_MS = 900;
/** Desde este largo, una respuesta con párrafos se parte en burbujas. */
export const LARGO_PARA_PARTIR = 280;
/** Máximo de burbujas por respuesta. */
export const MAX_BURBUJAS = 3;

/**
 * Cuánto mostrar "escribiendo…" antes de enviar `texto`.
 * `azar` (0 a 1) varía ±15 % para que no se vea mecánico.
 */
export function tiempoEscritura(texto: string, azar = 0.5): number {
  const largo = String(texto || '').length;
  const base = ESCRITURA_BASE_MS + largo * ESCRITURA_MS_POR_CARACTER;
  const variacion = 1 + (Math.min(1, Math.max(0, azar)) - 0.5) * 0.3;
  return Math.round(Math.min(ESCRITURA_MAX_MS, Math.max(ESCRITURA_BASE_MS, base * variacion)));
}

/**
 * Parte una respuesta larga en hasta MAX_BURBUJAS mensajes, por párrafos (como
 * escribe una persona). Las cortas o sin párrafos van en un solo mensaje. Los
 * párrafos cortos se juntan para no mandar burbujas de una línea.
 */
export function dividirRespuesta(texto: string): string[] {
  const limpio = String(texto || '').trim();
  if (!limpio) return [];
  if (limpio.length < LARGO_PARA_PARTIR) return [limpio];
  const parrafos = limpio.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (parrafos.length < 2) return [limpio];

  // Reparte los párrafos en grupos de largo parecido.
  const objetivo = limpio.length / Math.min(MAX_BURBUJAS, parrafos.length);
  const grupos: string[][] = [[]];
  let largoGrupo = 0;
  for (const p of parrafos) {
    const actual = grupos[grupos.length - 1];
    if (actual.length && largoGrupo + p.length > objetivo * 1.15 && grupos.length < MAX_BURBUJAS) {
      grupos.push([p]);
      largoGrupo = p.length;
    } else {
      actual.push(p);
      largoGrupo += p.length;
    }
  }
  return grupos.map((g) => g.join('\n\n'));
}
