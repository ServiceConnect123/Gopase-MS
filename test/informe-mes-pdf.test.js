const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const I = require(path.join(dist, 'payments', 'pdf', 'informe-mes-pdf.js'));

const datos = {
  conjunto: 'Conjunto', periodo: 'Noviembre 2026', generadoEl: '2026-12-03',
  ingresos: [{ nombre: 'Ana', concepto: 'Administración noviembre 2026', valor: 60000 }, { nombre: 'Beto', concepto: 'Piscina', fondo: 'Piscina', valor: 25000 }],
  ingresosExtra: [{ descripcion: 'Salón', fecha: '2026-11-20', monto: 15000 }],
  gastos: [{ descripcion: 'Aseo', fecha: '2026-11-02', monto: 40000 }, { descripcion: 'Luz', fecha: '2026-11-03', monto: 70000 }],
};

test('resumen del mes: totales, balance y origen por fondo', () => {
  const r = I.resumenMes(datos);
  assert.strictEqual(r.ingresos, 100000);
  assert.strictEqual(r.gastos, 110000);
  assert.strictEqual(r.balance, -10000);
  assert.deepStrictEqual(r.origen.map(([k]) => k), ['Administración', 'Piscina', 'Ingresos extra']);
});

test('top con Otros', () => {
  const t = I.topConOtros([['a', 5], ['b', 4], ['c', 3], ['d', 2]], 3);
  assert.deepStrictEqual(t, [['a', 5], ['b', 4], ['Otros', 5]]);
});

test('genera un PDF válido', () => {
  const s = I.pdfInformeMes(datos).toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
});
