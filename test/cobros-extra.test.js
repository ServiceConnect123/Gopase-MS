// Cobros extra (cuotas y aportes): reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/cobros-extra.rules.js'));

const fachada = {
  nombre: 'Fachada', modalidad: 'obligatorio', visibleParaPropietario: true,
  cuotas: [
    { n: 1, vence: '2026-11-15', valor: 80000 },
    { n: 2, vence: '2026-12-15', valor: 80000 },
    { n: 3, vence: '2027-01-15', valor: 80000 },
  ],
};
const hoy = '2026-12-20';
const pago = (n, estado, extra = {}) => ({ id: `p${n}`, tipoRecaudo: 'Fachada', cuotaN: n, estado, valor: '80000', ...extra });

test('estado de cada cuota: pagada, en revisión, vencida o pendiente', () => {
  const c = R.cuotasDeUnidad(fachada, [pago(1, 'Confirmado'), pago(3, 'Pendiente')], hoy);
  assert.deepStrictEqual(c.map((x) => x.estado), ['pagada', 'vencida', 'revision']);
  const r = R.resumenObligatorio(c);
  assert.strictEqual(r.pagadas, 1);
  assert.strictEqual(r.faltante, 160000);
  assert.strictEqual(r.vencidas, 1);
  assert.strictEqual(r.siguiente.n, 2);
});

test('un pago rechazado no cuenta y la cuota se lee también del concepto', () => {
  const c = R.cuotasDeUnidad(fachada, [pago(1, 'Rechazado'), { tipoRecaudo: 'fachada', concepto: 'Fachada · Cuota 2 de 3 · 2026', estado: 'Confirmado' }], hoy);
  assert.deepStrictEqual(c.map((x) => x.estado), ['vencida', 'pagada', 'pendiente']);
});

test('los pagos de otro fondo no cuentan', () => {
  const c = R.cuotasDeUnidad(fachada, [{ tipoRecaudo: 'Administración', cuotaN: 1, estado: 'Confirmado' }], hoy);
  assert.strictEqual(c[0].estado, 'vencida');
});

test('el concepto lleva fondo, cuota y año, sin nombre de mes', () => {
  assert.strictEqual(R.conceptoCuota('Fachada', 2, 4, 2026), 'Fachada · Cuota 2 de 4 · 2026');
  assert.strictEqual(R.conceptoAporte('Fondo de reserva', 2026), 'Fondo de reserva · Aporte · 2026');
});

const ctx = (extra = {}) => ({ usuario: 'ana', pagosUnidad: [], hoy, esPersonal: false, aplica: () => true, ...extra });

test('valida cuotas: no se paga dos veces ni una que está en revisión', () => {
  assert.ok(R.validarLineaExtra({ fondo: 'Fachada', cuota: 2 }, fachada, ctx()).ok);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Fachada', cuota: 1 }, fachada, ctx({ pagosUnidad: [pago(1, 'Confirmado')] })).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Fachada', cuota: 1 }, fachada, ctx({ pagosUnidad: [pago(1, 'Pendiente')] })).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Fachada', cuota: 9 }, fachada, ctx()).ok, false);
  const v = R.validarLineaExtra({ fondo: 'Fachada', cuota: 2 }, fachada, ctx());
  assert.strictEqual(v.valor, 80000);
  assert.strictEqual(v.cuotaN, 2);
});

test('valida aportes, cierre, visibilidad y a quién aplica', () => {
  const reserva = { nombre: 'Fondo de reserva', modalidad: 'voluntario', visibleParaPropietario: true };
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Fondo de reserva', monto: 0 }, reserva, ctx()).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Fondo de reserva', monto: 50000 }, reserva, ctx()).valor, 50000);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'X', monto: 1 }, { ...reserva, fechaCierre: '2026-12-01' }, ctx()).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'X', monto: 1 }, { ...reserva, visibleParaPropietario: false }, ctx()).ok, false);
  assert.ok(R.validarLineaExtra({ fondo: 'X', monto: 1 }, { ...reserva, visibleParaPropietario: false }, ctx({ esPersonal: true })).ok);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'X', monto: 1 }, reserva, ctx({ aplica: () => false })).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'X', monto: 1 }, { ...reserva, estado: 'cerrado' }, ctx()).ok, false);
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Admin' }, { esDefault: true }, ctx()).ok, false);
  // Un fondo antiguo sin modalidad se paga como aporte libre.
  assert.strictEqual(R.validarLineaExtra({ fondo: 'Donación', monto: 20000 }, { nombre: 'Donación', modalidad: 'libre' }, ctx()).cobro, 'aporte');
});

test('resumen voluntario: recaudo del conjunto, meta y aportes propios del año', () => {
  const reserva = { nombre: 'Fondo de reserva', metaMensual: 1000 };
  const pagos = [
    { tipoRecaudo: 'Fondo de reserva', estado: 'Confirmado', valor: '300', usuario: 'ana', fecha: '2026-03-01' },
    { tipoRecaudo: 'Fondo de reserva', estado: 'Confirmado', valor: '320', usuario: 'luis', fecha: '2026-04-01' },
    { tipoRecaudo: 'Fondo de reserva', estado: 'Pendiente', valor: '999', usuario: 'ana', fecha: '2026-05-01' },
    { tipoRecaudo: 'Fondo de reserva', estado: 'Confirmado', valor: '100', usuario: 'ana', fecha: '2025-05-01' },
  ];
  const r = R.resumenVoluntario(reserva, pagos, 'ana', 2026);
  assert.strictEqual(r.recaudado, 720);
  assert.strictEqual(r.pct, 72);
  assert.strictEqual(r.misAportesAnio, 300);
});

test('vista admin: cuota actual, unidades que pagaron, recaudado, deudores y por recordar', () => {
  const unidades = [
    { usuario: 'ana', nombre: 'Ana', unidad: '101', telefono: '1' },
    { usuario: 'luis', nombre: 'Luis', unidad: '102', telefono: '2' },
    { usuario: 'eva', nombre: 'Eva', unidad: '103', telefono: '3' },
  ];
  const pagos = {
    ana: [pago(1, 'Confirmado'), pago(2, 'Confirmado')],
    luis: [pago(1, 'Confirmado'), pago(2, 'Pendiente')],
    eva: [],
  };
  const r = R.resumenObligatorioConjunto(fachada, unidades, (u) => pagos[u], '2026-12-10');
  assert.strictEqual(r.cuotaActual.n, 2);
  assert.strictEqual(r.pagaronActual, 1);
  assert.strictEqual(r.recaudado, 80000 * 3);
  assert.strictEqual(r.esperado, 240000 * 3);
  assert.deepStrictEqual(r.deudores.map((d) => d.usuario), ['eva']);
  assert.deepStrictEqual(r.porRecordar, ['eva']);
  assert.strictEqual(R.cuotaActual(fachada.cuotas, '2027-05-01').n, 3);
});
