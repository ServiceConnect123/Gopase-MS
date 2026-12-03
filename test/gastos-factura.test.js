// Gastos: categorías y lectura de facturas con IA (reglas puras).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'reports/gastos.rules.js'));

test('normalizarCategoria: exacta, sin tildes, por pista y vacía', () => {
  assert.strictEqual(R.normalizarCategoria('Servicios publicos'), 'Servicios públicos');
  assert.strictEqual(R.normalizarCategoria('VIGILANCIA'), 'Vigilancia');
  assert.strictEqual(R.normalizarCategoria('Pago porteros'), 'Vigilancia');
  assert.strictEqual(R.normalizarCategoria('Arreglo bomba de agua'), 'Mantenimiento');
  assert.strictEqual(R.normalizarCategoria('Factura energía'), 'Servicios públicos');
  assert.strictEqual(R.normalizarCategoria('Algo raro'), 'Otro');
  assert.strictEqual(R.normalizarCategoria(''), '');
  assert.strictEqual(R.normalizarCategoria(undefined), '');
});

test('leerRespuestaFactura limpia monto, fecha y textos', () => {
  const d = R.leerRespuestaFactura({ esFactura: true, monto: '$120.000', proveedor: '  Hidro   Servicios ', fecha: '2026-12-02', descripcion: 'Arreglo bomba', categoria: 'mantenimiento' });
  assert.deepStrictEqual(d, { esFactura: true, monto: 120000, proveedor: 'Hidro Servicios', fecha: '2026-12-02', descripcion: 'Arreglo bomba', categoria: 'Mantenimiento' });
});

test('leerRespuestaFactura: fecha inválida vacía, categoría desconocida = Otro, no factura', () => {
  const d = R.leerRespuestaFactura({ monto: 98400.6, fecha: '02/12/2026', categoria: 'xyz' });
  assert.strictEqual(d.monto, 98401);
  assert.strictEqual(d.fecha, '');
  assert.strictEqual(d.categoria, 'Otro');
  assert.strictEqual(d.esFactura, true);
  assert.strictEqual(R.leerRespuestaFactura({ esFactura: false }).esFactura, false);
  assert.strictEqual(R.leerRespuestaFactura(null), null);
});

test('promptFactura incluye todas las categorías y la fecha', () => {
  const p = R.promptFactura('2026-12-02');
  assert.match(p, /2026-12-02/);
  for (const c of R.CATEGORIAS_GASTO) assert.ok(p.includes(`"${c}"`), c);
});
