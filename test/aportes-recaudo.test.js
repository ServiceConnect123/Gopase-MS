const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const R = require(path.join(dist, 'payments', 'aportes-recaudo.rules.js'));

const props = [
  { usuario: 'ana', nombre: 'Ana', unidad: 'Casa 1', telefono: '300' },
  { usuario: 'beto', nombre: 'Beto', unidad: 'Casa 2', telefono: '301' },
  { usuario: 'caro', nombre: 'Caro', unidad: 'Casa 3', telefono: '302' },
];
const pagos = [
  { usuario: 'ANA', valor: '50000', estado: 'Confirmado', fecha: '2026-10-01' },
  { usuario: 'ana', valor: '20000', estado: 'Parcial', fecha: '2026-11-05' },
  { usuario: 'beto', valor: '100000', estado: 'Confirmado', fecha: '2026-09-01' },
  { usuario: 'caro', valor: '30000', estado: 'Pendiente', fecha: '2026-12-01' },
  { usuario: 'caro', valor: '9', estado: 'Rechazado', fecha: '2026-12-01' },
  { usuario: 'exdueno', valor: '10000', estado: 'Confirmado', fecha: '2026-01-01' },
];

test('aportes por propietario: suma confirmados y parciales, en revisión aparte, incluye a quien no aportó', () => {
  const f = R.aportesPorPropietario(props, pagos);
  assert.deepStrictEqual(f.map((x) => [x.nombre, x.aportado, x.pagos]), [['Beto', 100000, 1], ['Ana', 70000, 2], ['exdueno', 10000, 1], ['Caro', 0, 0]]);
  assert.strictEqual(f[1].ultimoPago, '2026-11-05');
  assert.strictEqual(f[3].enRevision, 30000);
});

test('obligatorio: agrega cuotas pagadas, faltante y deuda vencida', () => {
  const f = R.aportesPorPropietario(props, pagos, {
    filasCuotas: [{ usuario: 'caro', cuotas: [{ estado: 'pagada' }, { estado: 'vencida' }, { estado: 'pendiente' }], faltante: 60000, vencidas: 1, deudaVencida: 30000 }],
  });
  const caro = f.find((x) => x.nombre === 'Caro');
  assert.strictEqual(caro.cuotasPagadas, '1 de 3');
  assert.strictEqual(caro.deudaVencida, 30000);
});

test('por mes: filtra pagos, nombra el mes y calcula la meta del mes', () => {
  assert.strictEqual(R.esMes('2026-12'), true);
  assert.strictEqual(R.esMes('2026-13'), false);
  assert.strictEqual(R.nombreMes('2026-12'), 'Diciembre 2026');
  assert.deepStrictEqual(R.pagosDelMes(pagos, '2026-11').map((p) => p.valor), ['20000']);
  const oblig = { modalidad: 'obligatorio', cuotas: [{ vence: '2026-12-10', valor: 30000 }, { vence: '2027-01-10', valor: 30000 }] };
  assert.strictEqual(R.metaDelMes(oblig, '2026-12', 3), 90000);
  assert.strictEqual(R.metaDelMes({ modalidad: 'voluntario', metaMensual: 500000 }, '2026-12', 3), 500000);
});
