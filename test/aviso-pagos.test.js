// Aviso al admin de cada pago nuevo por confirmar (antes: conteo diario erróneo).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'notifications/aviso-pagos.rules.js'));

const ahora = Date.parse('2026-12-01T18:30:00Z');
const hace = (h) => new Date(ahora - h * 3600_000).toISOString();

test('solo pagos nuevos: no avisados y creados en los últimos 3 días', () => {
  const pend = [
    { id: 'a', usuario: 'alex', concepto: 'Diciembre', valor: '60000', createdAt: hace(1) },
    { id: 'b', usuario: 'alex', concepto: 'Noviembre', valor: '60000', createdAt: hace(1) },
    { id: 'viejo', usuario: 'x', concepto: 'Marzo', valor: '60000', createdAt: hace(24 * 40) },
    { id: 'sinfecha', usuario: 'y', concepto: 'Abril', valor: '60000', createdAt: '' },
    { id: 'ya', usuario: 'z', concepto: 'Mayo', valor: '60000', createdAt: hace(2) },
  ];
  const r = R.pagosParaAvisar(pend, new Set(['ya']), ahora);
  assert.deepStrictEqual(r.map((p) => p.id), ['a', 'b']);
});

test('mensaje: de quién es, unidad, meses, total y enlace a Pagos', () => {
  const pagos = [
    { id: 'a', usuario: 'alex', nombre: 'ALEX', unidad: '97', concepto: 'Noviembre', valor: '60000' },
    { id: 'b', usuario: 'alex', nombre: 'ALEX', unidad: '97', concepto: 'Diciembre', valor: '60.000' },
  ];
  const m = R.mensajeAvisoPagos({ adminNombre: 'Ana Pérez', conjunto: 'Villa Mayra 2 & 3', pagos, url: 'https://app.ejemplo/app/payments' });
  assert.match(m, /^Hola Ana, se registró un pago por confirmar en \*Villa Mayra 2 & 3\*:/);
  assert.match(m, /• \*ALEX\* \(97\) · Noviembre, Diciembre · \$120\.000/);
  assert.match(m, /Revísalo y confírmalo aquí: https:\/\/app\.ejemplo\/app\/payments$/);
  assert.doesNotMatch(m, /13|pendientes por aprobar/);
});

test('varios propietarios: un renglón por persona', () => {
  const m = R.mensajeAvisoPagos({ conjunto: 'C', url: 'u', pagos: [
    { id: '1', usuario: 'a', nombre: 'Ana', concepto: 'Diciembre', valor: '60000' },
    { id: '2', usuario: 'b', nombre: 'Beto', unidad: '8B', concepto: 'Diciembre', valor: '60000' },
  ] });
  assert.match(m, /^Hola, se registraron 2 pagos por confirmar/);
  assert.match(m, /• \*Ana\* · Diciembre · \$60\.000\n• \*Beto\* \(8B\) · Diciembre · \$60\.000/);
});
