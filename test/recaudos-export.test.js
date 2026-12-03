const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const R = require(path.join(dist, 'payments', 'recaudos-export.rules.js'));

const resumen = {
  porFondo: [
    { nombre: 'Administración', esDefault: true, recaudado: 9e6, gastado: 1e6, trasladado: 0, neto: 8e6, metaAnual: 0 },
    { nombre: 'Fondo de imprevistos', esDefault: false, cajaPropia: true, recaudado: 500000, gastado: 0, trasladado: -100000, neto: 400000, metaAnual: 1200000 },
    { nombre: 'Piscina', esDefault: false, cajaPropia: false, recaudado: 300000, gastado: 50000, trasladado: 0, neto: 250000, metaAnual: 0 },
  ],
  cajas: [{ nombre: 'Fondo de imprevistos', saldoInicial: 200000, ingresos: 500000, gastos: 0, ajuste: 0, traslados: -100000, usoRestringido: true, saldoCaja: 600000 }],
  movimientos: [
    { tipo: 'Ingreso', caja: 'Fondo de imprevistos', fecha: '2026-03-01', descripcion: 'Cuota', monto: 50000 },
    { tipo: 'Gasto', caja: 'Caja general', fecha: '2026-03-02', descripcion: 'Aseo', monto: 10000 },
  ],
  traslados: [
    { fecha: '2026-04-01', desde: 'Fondo de imprevistos', hacia: 'Administración', monto: 100000, prestamo: true, devuelto: false, motivo: 'Bomba' },
    { fecha: '2026-05-01', desde: 'Administración', hacia: 'Otra', monto: 1, prestamo: false },
  ],
};

test('balances: excluye administración; caja propia con arrastre, caja general con neto', () => {
  const f = R.filasBalances(resumen);
  assert.deepStrictEqual(f.map((x) => x.tipo), ['Fondo de imprevistos', 'Piscina']);
  assert.strictEqual(f[0].caja, 'Caja propia');
  assert.strictEqual(f[0].saldo, 600000);
  assert.strictEqual(f[0].saldoInicial, 200000);
  assert.strictEqual(f[0].usoRestringido, 'Sí');
  assert.strictEqual(f[1].caja, 'Caja general');
  assert.strictEqual(f[1].saldo, 250000);
  assert.strictEqual(f[1].saldoInicial, null);
});

test('movimientos y traslados: solo de esos tipos de recaudo', () => {
  assert.deepStrictEqual(R.filasMovimientos(resumen).map((m) => m.descripcion), ['Cuota']);
  const t = R.filasTraslados(resumen);
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].tipo, 'Préstamo pendiente');
});
