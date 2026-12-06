// Mover un pago a otro mes: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/mover-mes.rules.js'));

test('lee mes y año del concepto', () => {
  assert.deepStrictEqual(R.mesAnioDeConcepto('Recaudo extra Diciembre 2027'), { mes: 11, anio: 2027 });
  assert.deepStrictEqual(R.mesAnioDeConcepto('Administración enero 2026'), { mes: 0, anio: 2026 });
  assert.strictEqual(R.mesAnioDeConcepto('Abono inicial acuerdo de pago'), null);
  assert.strictEqual(R.mesAnioDeConcepto('Administración Enero'), null);
});

test('reescribe solo el mes y el año', () => {
  assert.strictEqual(R.moverConcepto('Recaudo extra Diciembre 2027', 0, 2027), 'Recaudo extra Enero 2027');
  assert.strictEqual(R.moverConcepto('Administración Diciembre 2027', 0, 2026), 'Administración Enero 2026');
  assert.strictEqual(R.moverConcepto('Pago de diciembre 2027 (abono)', 2, 2028), 'Pago de Marzo 2028 (abono)');
  assert.strictEqual(R.moverConcepto('Abono inicial', 0, 2027), null);
  assert.strictEqual(R.moverConcepto('Administración Enero 2026', 12, 2026), null);
});

test('detecta el mes ocupado por otro pago del mismo usuario y recaudo', () => {
  const pago = { id: 'a', usuario: 'claudia', concepto: 'Recaudo extra Diciembre 2027', estado: 'Pendiente', tipoRecaudo: 'Recaudo extra' };
  const otros = [
    pago,
    { id: 'b', usuario: 'claudia', concepto: 'Administración Enero 2027', estado: 'Confirmado', tipoRecaudo: 'Administración' },
    { id: 'c', usuario: 'claudia', concepto: 'Recaudo extra Febrero 2027', estado: 'Rechazado', tipoRecaudo: 'Recaudo extra' },
    { id: 'd', usuario: 'otro', concepto: 'Recaudo extra Enero 2027', estado: 'Confirmado', tipoRecaudo: 'Recaudo extra' },
    { id: 'e', usuario: 'claudia', concepto: 'Recaudo extra Marzo 2027', estado: 'Confirmado', tipoRecaudo: 'Recaudo extra' },
  ];
  assert.strictEqual(R.pagoQueOcupa(otros, pago, 0, 2027), null); // Admin y otro usuario no cuentan
  assert.strictEqual(R.pagoQueOcupa(otros, pago, 1, 2027), null); // rechazado no ocupa
  assert.strictEqual(R.pagoQueOcupa(otros, pago, 2, 2027).id, 'e');
});

test('valida el destino', () => {
  assert.deepStrictEqual(R.validarDestino({ mes: 0, anio: 2027 }), { ok: true, mes: 0, anio: 2027 });
  assert.strictEqual(R.validarDestino({ mes: 12, anio: 2027 }).ok, false);
  assert.strictEqual(R.validarDestino({ mes: '1', anio: 'x' }).ok, false);
});
