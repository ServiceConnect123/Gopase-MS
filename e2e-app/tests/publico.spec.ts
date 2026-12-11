import { test } from '@playwright/test';
import { expect } from './ayudas';

test('la entrada carga y ofrece recuperar el acceso', async ({ page }) => {
  await page.goto('/auth/login');
  await expect(page.getByPlaceholder('Tu cédula, correo o usuario')).toBeVisible();
  await page.getByText('¿Olvidaste tu contraseña?').click();
  await expect(page.getByText('Recuperar el acceso')).toBeVisible();
  // Una cuenta que no existe: misma respuesta que una real y no se envía nada.
  await page.getByPlaceholder('Con lo que entras a GoPase').fill(`no-existe-e2e-${Date.now()}`);
  await page.getByRole('button', { name: 'Enviarme un código' }).click();
  await expect(page.getByText(/te enviamos un código al WhatsApp/)).toBeVisible();
  await expect(page.getByPlaceholder('000000')).toBeVisible();
});

test('credenciales incorrectas muestran el motivo', async ({ page }) => {
  await page.goto('/auth/login');
  await page.getByPlaceholder('Tu cédula, correo o usuario').fill('no-existe-e2e');
  await page.getByPlaceholder('Contraseña', { exact: true }).fill('ClaveFalsa#123');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByText(/Credenciales incorrectas/)).toBeVisible();
});
