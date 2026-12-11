// Portería: lista de residentes con estado, sin montos.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { residentesParaPorteria } = require(path.join(__dirname, '../dist/guests/residentes-porteria.rules.js'));

test('solo nombre, unidad y estado; ordenado por unidad', () => {
  const r = residentesParaPorteria([
    { username: 'b', name: 'Beto', unit: 'Casa 10', isAlDia: false, paidTotal: 900000, phone: '300' },
    { username: 'a', name: 'Ana', unit: 'Casa 2', isAlDia: true, paidTotal: 100 },
    { username: 'c', name: 'Caro', unit: 'Casa 3', sinInicioCobro: true },
    { name: 'sin usuario' },
  ]);
  assert.deepStrictEqual(r, [
    { usuario: 'a', nombre: 'Ana', unidad: 'Casa 2', estado: 'al_dia' },
    { usuario: 'c', nombre: 'Caro', unidad: 'Casa 3', estado: 'sin_dato' },
    { usuario: 'b', nombre: 'Beto', unidad: 'Casa 10', estado: 'en_mora' },
  ]);
  assert.ok(r.every((x) => !('paidTotal' in x) && !('phone' in x)));
});
