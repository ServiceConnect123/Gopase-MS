/**
 * Versión de WhatsApp Web con la que se conecta Baileys.
 *
 * Si no se indica, Baileys usa la versión fija que trae su paquete. Cuando
 * WhatsApp la deja de aceptar, TODAS las conexiones se cierran con code=405
 * (pasó desde el 30 nov 2026: ningún conjunto pudo vincular ni reconectar).
 * Por eso se consulta la versión vigente al conectar, con un tope de tiempo y
 * caché, y se puede fijar a mano con WHATSAPP_WEB_VERSION="2,3000,1027934701".
 */
export type WaVersion = [number, number, number];

/** "2,3000,1027934701" o "2.3000.1027934701" → [2, 3000, 1027934701]; null si no es válida. */
export function parseWaVersion(raw: unknown): WaVersion | null {
  const partes = String(raw ?? '')
    .trim()
    .split(/[.,\s]+/)
    .filter(Boolean)
    .map((p) => Number(p));
  if (partes.length !== 3 || partes.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return partes as WaVersion;
}

type Buscador = () => Promise<{ version?: unknown; isLatest?: boolean; error?: unknown } | undefined>;

/**
 * Resuelve la versión: primero WHATSAPP_WEB_VERSION; si no, la vigente según
 * los buscadores de Baileys (en orden), con tope de `timeoutMs`. Devuelve null
 * si nada sirve (Baileys usará la suya).
 */
export async function resolverWaVersion(opts: {
  env?: string;
  buscadores: Buscador[];
  timeoutMs?: number;
}): Promise<{ version: WaVersion; origen: string } | null> {
  const fija = parseWaVersion(opts.env);
  if (fija) return { version: fija, origen: 'WHATSAPP_WEB_VERSION' };
  for (const [i, buscar] of opts.buscadores.entries()) {
    try {
      const r = await Promise.race([
        buscar(),
        new Promise<undefined>((res) => setTimeout(() => res(undefined), opts.timeoutMs ?? 8000)),
      ]);
      const v = Array.isArray(r?.version) ? parseWaVersion(r!.version.join(',')) : null;
      if (v && !r?.error) return { version: v, origen: `buscador ${i + 1}` };
    } catch {
      /* se prueba el siguiente */
    }
  }
  return null;
}
