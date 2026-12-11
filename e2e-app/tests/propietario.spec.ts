import { test } from '@playwright/test';
import { entrar, expect, requiere } from './ayudas';

test.beforeEach(() => requiere('PROPIETARIO'));

test('propietario: Inicio y Pagos cargan', async ({ page }) => {
  await entrar(page, 'PROPIETARIO');
  await expect(page.getByText(/^Hola, /)).toBeVisible();
  await page.goto('/app/payments');
  await expect(page.getByRole('button', { name: /Pagar administración/ })).toBeVisible();
});

test('propietario: «Pagar administración» llega al resumen sin pagar', async ({ page }) => {
  await entrar(page, 'PROPIETARIO');
  await page.goto('/app/payments');
  await page.getByRole('button', { name: /Pagar administración/ }).click();
  await expect(page.getByText(/¿Qué meses vas a pagar\?|Meses/).first()).toBeVisible();
});
