const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { filtrarListaPagos } = require(path.join(__dirname, '../dist/payments/lista-filtros.rules.js'));

const ahora = new Date('2026-12-11T12:00:00').getTime();
const pagos = [
  { id: 1, estado: 'Pendiente', fecha: '2026-12-10' },
  { id: 2, estado: 'Confirmado', fecha: '2026-12-09' },
  { id: 3, estado: 'procesando', fecha: '2025-01-05' },
  { id: 4, estado: 'Rechazado', fecha: '' },
  { id: 5, dato_6: 'pendiente', dato_5: '2026-11-01' },
];

test('por_confirmar: solo pendientes y en proceso', () => {
  assert.deepStrictEqual(filtrarListaPagos(pagos, { estado: 'por_confirmar' }, ahora).map((x) => x.id), [1, 3, 5]);
});

test('recientes: últimos N días, los sin fecha se quedan', () => {
  assert.deepStrictEqual(filtrarListaPagos(pagos, { recientesDias: 7 }, ahora).map((x) => x.id), [1, 2, 4]);
});

test('sin filtros devuelve todo', () => {
  assert.strictEqual(filtrarListaPagos(pagos, {}, ahora).length, 5);
});
