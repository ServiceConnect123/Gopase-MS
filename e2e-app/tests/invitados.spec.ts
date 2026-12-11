import { test } from '@playwright/test';
import { entrar, expect, requiere } from './ayudas';

// Recorrido completo: el residente crea un invitado con QR, portería valida el
// código y registra la entrada; al final el residente lo borra.
test('invitado con QR: crear, validar en portería y registrar entrada', async ({ browser }) => {
  requiere('PROPIETARIO', 'VIGILANTE');
  const nombre = `E2E Invitado ${Date.now()}`;

  const residente = await (await browser.newContext()).newPage();
  await entrar(residente, 'PROPIETARIO');
  await residente.goto('/app/guests');
  await residente.getByRole('button', { name: 'Nuevo invitado' }).click();
  await residente.getByPlaceholder('Nombre completo').fill(nombre);
  await residente.getByRole('button', { name: 'Registrar y generar QR' }).click();
  // El QR muestra el código de 6 caracteres junto a «Código».
  const etiqueta = residente.getByText('Código', { exact: true });
  await expect(etiqueta).toBeVisible();
  const codigo = (await etiqueta.locator('xpath=following-sibling::*[1]').innerText()).trim();
  expect(codigo).toMatch(/^[A-Z0-9]{6}$/);

  const porteria = await (await browser.newContext()).newPage();
  await entrar(porteria, 'VIGILANTE');
  await porteria.goto(`/app/guests?codigo=${codigo}`);
  await expect(porteria.getByText('Invitado autorizado')).toBeVisible();
  await porteria.getByRole('button', { name: 'Registrar entrada' }).click();
  await porteria.goto('/app/guests');
  await expect(porteria.getByText(nombre)).toBeVisible();

  // El mismo QR ya no sirve.
  await porteria.goto(`/app/guests?codigo=${codigo}`);
  await expect(porteria.getByText('QR no válido')).toBeVisible();

  // Limpieza: el residente lo borra (pestaña Historial no aplica: es de hoy).
  await residente.goto('/app/guests');
  await residente.getByRole('button', { name: `Eliminar a ${nombre}` }).click().catch(() => {});
});

test('portería: Inicio con directorio y formulario de visitante sin QR', async ({ page }) => {
  requiere('VIGILANTE');
  await entrar(page, 'VIGILANTE');
  await expect(page.getByText('Portería').first()).toBeVisible();
  await expect(page.getByText(/\d+ residentes?/)).toBeVisible();
  await page.goto('/app/guests');
  await page.getByRole('button', { name: 'Visitante sin QR' }).click();
  await expect(page.getByText('Visita a')).toBeVisible();
});
