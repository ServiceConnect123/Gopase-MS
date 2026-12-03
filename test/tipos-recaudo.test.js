// Tipos de recaudo (asistente): reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'funds/funds.rules.js'));

test('el plan reparte el valor en cuotas mensuales y la última absorbe el redondeo', () => {
  const p = R.planDeCuotas(100000, 3, '2026-12-15');
  assert.deepStrictEqual(p.map((c) => c.vence), ['2026-12-15', '2027-01-15', '2027-02-15']);
  assert.deepStrictEqual(p.map((c) => c.valor), [33333, 33333, 33334]);
  assert.strictEqual(p.reduce((s, c) => s + c.valor, 0), 100000);
});

test('un día 31 cae en el último día de los meses cortos', () => {
  const p = R.planDeCuotas(400000, 3, '2027-01-31');
  assert.deepStrictEqual(p.map((c) => c.vence), ['2027-01-31', '2027-02-28', '2027-03-31']);
});

test('obligatorio exige valor, cuotas y primer cobro; fija el cierre en la última cuota', () => {
  assert.strictEqual(R.normalizarCobro({ modalidad: 'obligatorio', numCuotas: 4, fechaPrimerCobro: '2026-12-15' }).ok, false);
  const r = R.normalizarCobro({ modalidad: 'obligatorio', valorTotal: 320000, numCuotas: 4, fechaPrimerCobro: '2026-11-15' });
  assert.ok(r.ok);
  assert.strictEqual(r.patch.cuotas.length, 4);
  assert.strictEqual(r.patch.fechaCierre, '2027-02-15');
  assert.strictEqual(r.patch.montoSugerido, 0);
});

test('voluntario no tiene cuotas y valida el cierre', () => {
  const r = R.normalizarCobro({ modalidad: 'voluntario', montoSugerido: 50000, fechaPrimerCobro: '2026-12-01' });
  assert.ok(r.ok);
  assert.deepStrictEqual(r.patch.cuotas, []);
  assert.strictEqual(r.patch.montoSugerido, 50000);
  assert.strictEqual(R.normalizarCobro({ modalidad: 'voluntario', fechaPrimerCobro: '2026-12-01', fechaCierre: '2026-11-01' }).ok, false);
});

test('a quién aplica: todas, por tarifa o unidades puntuales', () => {
  assert.ok(R.aplicaAUnidad({ aplicaA: 'todas' }, 'ana'));
  assert.ok(R.aplicaAUnidad({ aplicaA: 'tarifa', tarifas: ['t1'] }, 'ana', 't1'));
  assert.ok(!R.aplicaAUnidad({ aplicaA: 'tarifa', tarifas: ['t1'] }, 'ana', ''));
  assert.ok(R.aplicaAUnidad({ aplicaA: 'tarifa', tarifas: ['base'] }, 'ana', ''));
  assert.ok(!R.aplicaAUnidad({ aplicaA: 'unidades', unidades: ['luis'] }, 'ana'));
  assert.strictEqual(R.normalizarCobro({ modalidad: 'voluntario', aplicaA: 'unidades', unidades: [] }).ok, false);
});

test('modalidad de fondos antiguos y de Administración', () => {
  assert.strictEqual(R.modalidadDe({ esDefault: true }), null);
  assert.strictEqual(R.modalidadDe({ nombre: 'Donaciones' }), 'libre');
  assert.strictEqual(R.modalidadDe({ modalidad: 'Voluntario' }), 'voluntario');
});

test('detecta pagos del fondo por nombre; sin tipo cuenta como Administración', () => {
  const pagos = [{ tipoRecaudo: 'Fachada ' }, { concepto: 'x' }];
  assert.ok(R.fondoTienePagos('fachada', pagos));
  assert.ok(R.fondoTienePagos('Administración', pagos));
  assert.ok(!R.fondoTienePagos('Donaciones', pagos));
});
