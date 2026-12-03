// Inicio del cobro inferido de los pagos (sin fecha de ingreso): reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/inicio-cobro.rules.js'));

const idx = (anio, mes) => anio * 12 + mes;
const conf = (concepto, extra = {}) => ({ concepto, estado: 'Confirmado', ...extra });

test('empezó a pagar en enero con 2+ meses seguidos: inicia en enero', () => {
  const pagos = [conf('Enero 2026'), conf('Febrero 2026'), conf('Marzo 2026')];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2026, 0));
});

test('varios meses en un mismo pago cuentan como seguidos', () => {
  const pagos = [conf('Administración Noviembre, Diciembre 2025')];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2025, 10));
});

test('seguidos entre diciembre y enero del año siguiente', () => {
  const pagos = [conf('Diciembre 2025'), conf('Enero 2026')];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2025, 11));
});

test('un solo mes pagado o meses sueltos: no se infiere (regla anterior)', () => {
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin([conf('Enero 2026')])), null);
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin([conf('Enero 2026'), conf('Marzo 2026')])), null);
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin([])), null);
});

test('los 2 seguidos pueden ser después del primer pago: el inicio es el primer pago', () => {
  const pagos = [conf('Enero 2026'), conf('Abril 2026'), conf('Mayo 2026')];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2026, 0));
});

test('solo cuentan pagos confirmados', () => {
  const pagos = [
    { concepto: 'Octubre 2025', estado: 'Pendiente' },
    { concepto: 'Noviembre 2025', estado: 'Rechazado' },
    conf('Enero 2026'),
    conf('Febrero 2026'),
  ];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2026, 0));
});

test('un recaudo extra no marca el inicio; sin fondo = Administración', () => {
  const pagos = [
    conf('Agosto 2025', { tipoRecaudo: 'Cuota extraordinaria' }),
    conf('Septiembre 2025', { tipoRecaudo: 'Cuota extraordinaria' }),
    conf('Enero 2026', { tipoRecaudo: 'Administracion' }),
    conf('Febrero 2026'),
  ];
  assert.strictEqual(R.inicioPorPagos(R.mesesConfirmadosAdmin(pagos)), idx(2026, 0));
  assert.strictEqual(R.esDeAdministracion({ tipoRecaudo: 'Administración' }), true);
  assert.strictEqual(R.esDeAdministracion({ tipoRecaudo: 'Parqueadero' }), false);
});
