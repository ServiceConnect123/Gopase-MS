import { test } from '@playwright/test';
import { entrar, expect, requiere } from './ayudas';

test.beforeEach(() => requiere('CONTADOR'));

test('contador: entra a Finanzas y Pagos es solo consulta', async ({ page }) => {
  await entrar(page, 'CONTADOR');
  await page.waitForURL(/\/app\/kpi/);
  await page.goto('/app/payments');
  await expect(page.getByText(/Pagos/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Registrar pago' })).toHaveCount(0);
  await page.goto('/app/expenses');
  await expect(page.getByRole('button', { name: /^\+? ?Gasto$/ })).toHaveCount(0);
});
