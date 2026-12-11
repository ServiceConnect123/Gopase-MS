import { expect, Page, test } from '@playwright/test';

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

export { expect };
