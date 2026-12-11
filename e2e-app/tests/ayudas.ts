import { Browser, expect, Page, test as base } from '@playwright/test';

/**
 * QA está detrás de la protección de Vercel. Con VERCEL_BYPASS (clave de
 * «Protection Bypass for Automation» del proyecto) la primera visita deja una
 * cookie y el resto navega normal. Va por cookie y no por encabezado para no
 * tocar las llamadas al backend (CORS).
 */
export const test = base.extend({
  context: async ({ context, baseURL }, use) => {
    const clave = process.env.VERCEL_BYPASS || '';
    if (clave) {
      const p = await context.newPage();
      await p.goto(`${baseURL}/?x-vercel-protection-bypass=${encodeURIComponent(clave)}&x-vercel-set-bypass-cookie=samesitenone`);
      await p.close();
    }
    await use(context);
  },
});

/** Cuenta de prueba desde variables de entorno (secretos del repositorio). */
export function cuenta(nombre: 'PROPIETARIO' | 'VIGILANTE' | 'CONTADOR') {
  const usuario = process.env[`QA_${nombre}_USUARIO`] || '';
  const clave = process.env[`QA_${nombre}_CLAVE`] || '';
  return { usuario, clave, hay: !!usuario && !!clave };
}

/** Salta la prueba si no hay credenciales para ese rol. */
export function requiere(...nombres: Array<'PROPIETARIO' | 'VIGILANTE' | 'CONTADOR'>) {
  for (const n of nombres) test.skip(!cuenta(n).hay, `Falta el secreto QA_${n}_USUARIO / QA_${n}_CLAVE`);
}

/** Página en un contexto propio (otra sesión), con el paso de la protección de Vercel. */
export async function paginaNueva(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const ctx = await browser.newContext({ baseURL });
  const clave = process.env.VERCEL_BYPASS || '';
  const page = await ctx.newPage();
  if (clave) await page.goto(`${baseURL}/?x-vercel-protection-bypass=${encodeURIComponent(clave)}&x-vercel-set-bypass-cookie=samesitenone`);
  return page;
}

export async function entrar(page: Page, nombre: 'PROPIETARIO' | 'VIGILANTE' | 'CONTADOR') {
  const c = cuenta(nombre);
  await page.goto('/auth/login');
  await page.getByPlaceholder('Tu cédula, correo o usuario').fill(c.usuario);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(c.clave);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(/\/app\//, { timeout: 90_000 });
}

/** Fecha de hoy en Bogotá (YYYY-MM-DD). */
export const hoy = () => new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10);

// Si una prueba falla, deja en el log la dirección y el texto visible de la
// página (el informe con capturas se puede bajar del artefacto «informe-e2e»).
test.afterEach(async ({ page }, info) => {
  if (info.status === info.expectedStatus) return;
  try {
    const texto = (await page.locator('body').innerText({ timeout: 3000 })).replace(/\s+/g, ' ').slice(0, 600);
    console.log(`[diagnóstico] ${info.title}\n  url: ${page.url()}\n  título: ${await page.title()}\n  texto: ${texto || '(vacío)'}`);
  } catch (e: any) {
    console.log(`[diagnóstico] ${info.title}: no se pudo leer la página (${e?.message})`);
  }
});

export { expect };
