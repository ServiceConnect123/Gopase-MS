// Quién paga cuota y cuenta en la cartera (OBS-14): el personal sin unidad no.
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { pagaCuota } = require(path.join(dist, 'tenants/tenant-rules.js'));

test('propietario paga aunque no tenga unidad registrada', () => {
  assert.strictEqual(pagaCuota({ rol: 'propietario', parcela: '' }), true);
  assert.strictEqual(pagaCuota({ rol: 'Propietario', parcela: 'Casa 6' }), true);
});

test('admin y roles personalizados: solo con unidad (residentes)', () => {
  assert.strictEqual(pagaCuota({ rol: 'admin', parcela: '' }), false);
  assert.strictEqual(pagaCuota({ rol: 'admin' }), false);
  assert.strictEqual(pagaCuota({ rol: 'admin', parcela: 'Torre 2 301' }), true);
  assert.strictEqual(pagaCuota({ rol: 'contador', dato_10: 'Casa 3' }), true);
  // Forma de Home (DashboardUser): role + unidad.
  assert.strictEqual(pagaCuota({ role: 'admin', unidad: '' }), false);
  assert.strictEqual(pagaCuota({ role: 'admin', unidad: 'Casa 1' }), true);
});

test('sin cartera: superAdmin, vigilante, inquilino y desactivado', () => {
  for (const rol of ['superAdmin', 'vigilante', 'inquilino', 'desactivado']) {
    assert.strictEqual(pagaCuota({ rol, parcela: 'Casa 1' }), false, rol);
  }
  assert.strictEqual(pagaCuota(null), false);
});
