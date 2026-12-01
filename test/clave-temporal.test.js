// Clave temporal aleatoria (OBS-01): distinta por cuenta y cumple la política.
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { claveTemporalAleatoria } = require(path.join(dist, 'auth/clave-temporal.util.js'));
const POLITICA = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

test('cumple la política de contraseñas y tiene 12 caracteres', () => {
  for (let i = 0; i < 200; i++) {
    const c = claveTemporalAleatoria();
    assert.strictEqual(c.length, 12);
    assert.match(c, POLITICA);
  }
});

test('no se repite entre cuentas (ya no hay una clave fija)', () => {
  const vistas = new Set();
  for (let i = 0; i < 500; i++) vistas.add(claveTemporalAleatoria());
  assert.strictEqual(vistas.size, 500);
  assert.ok(!vistas.has('Gopase2025*'));
});
