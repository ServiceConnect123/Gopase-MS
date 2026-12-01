// Pagos de un conjunto: los de usuarios eliminados siguen contando (OBS-24).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { pagosDelConjunto } = require(path.join(dist, 'payments/pagos-conjunto.rules.js'));

const usuarios = [
  { usuario: 'ana', conjunto: 'QA' },
  { usuario: 'beto', conjunto: 'Otro' },
];
const es = pagosDelConjunto(usuarios, 'QA');

test('cuentan los pagos de los usuarios actuales del conjunto', () => {
  assert.strictEqual(es({ usuario: 'ana', conjunto: '' }), true);
  assert.strictEqual(es({ usuario: 'beto', conjunto: 'Otro' }), false);
});

test('el pago de un usuario eliminado sigue en su conjunto (no en otro)', () => {
  assert.strictEqual(es({ usuario: 'temporal', conjunto: 'QA' }), true);
  assert.strictEqual(es({ usuario: 'temporal', conjunto: 'qa ' }), true);
  assert.strictEqual(es({ usuario: 'temporal', conjunto: 'Otro' }), false);
  // Pago antiguo sin conjunto de un usuario eliminado: no se puede ubicar.
  assert.strictEqual(es({ usuario: 'temporal', conjunto: '' }), false);
});

test('un usuario que existe en otro conjunto no se cuela por el conjunto del pago', () => {
  assert.strictEqual(es({ usuario: 'beto', conjunto: 'QA' }), false);
});
