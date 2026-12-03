const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const R = require(path.join(dist, 'notifications', 'recordatorios.rules.js'));

// 2026-12-03 es jueves. Hora Colombia = UTC-5.
const co = (iso) => Date.parse(iso + '-05:00');
const DIA = 86400000;

test('horario: lunes a sábado 8:00-18:59 Colombia', () => {
  assert.strictEqual(R.enHorario(co('2026-12-03T08:00:00')), true);
  assert.strictEqual(R.enHorario(co('2026-12-03T18:59:00')), true);
  assert.strictEqual(R.enHorario(co('2026-12-03T19:00:00')), false);
  assert.strictEqual(R.enHorario(co('2026-12-03T07:59:00')), false);
  assert.strictEqual(R.enHorario(co('2026-12-05T10:00:00')), true); // sábado
  assert.strictEqual(R.enHorario(co('2026-12-06T10:00:00')), false); // domingo
});

test('próxima franja: noche → mañana 8:00; sábado noche → lunes', () => {
  const t = co('2026-12-03T20:15:30');
  assert.strictEqual(t + R.msHastaHorario(t), co('2026-12-04T08:00:00'));
  assert.strictEqual(R.textoProximaFranja(t), 'mañana a las 8:00');
  const s = co('2026-12-05T19:30:00');
  assert.strictEqual(s + R.msHastaHorario(s), co('2026-12-07T08:00:00'));
  assert.strictEqual(R.textoProximaFranja(s), 'el lunes a las 8:00');
  const m = co('2026-12-03T06:10:00');
  assert.strictEqual(R.textoProximaFranja(m), 'hoy a las 8:00');
  assert.strictEqual(R.msHastaHorario(co('2026-12-03T10:00:00')), 0);
});

test('acuerdo al día vs. en mora', () => {
  const base = { estado: 'activo', diasGracia: 5 };
  assert.strictEqual(R.acuerdoAlDia({ ...base, cuotas: [{ estado: 'pagado', fechaVencimiento: '2026-11-01' }, { estado: 'pendiente', fechaVencimiento: '2026-12-01' }] }, '2026-12-03'), true);
  assert.strictEqual(R.acuerdoAlDia({ ...base, cuotas: [{ estado: 'pendiente', fechaVencimiento: '2026-11-20' }] }, '2026-12-03'), false);
  assert.strictEqual(R.acuerdoAlDia({ ...base, cuotas: [{ estado: 'en_revision', fechaVencimiento: '2026-11-20' }] }, '2026-12-03'), true);
  assert.strictEqual(R.acuerdoAlDia({ estado: 'liquidado', cuotas: [] }, '2026-12-03'), false);
});

test('plan: omite por confirmar, acuerdo y reciente; respeta el cupo en orden', () => {
  const ahora = co('2026-12-03T10:00:00');
  const d = ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => ({ username: u.toUpperCase(), name: 'N' + u }));
  const p = R.planRecordatorios(d, {
    ultimos: { c: ahora - 3 * DIA, d: ahora - 8 * DIA },
    porConfirmar: new Set(['a']),
    acuerdoAlDia: new Set(['b']),
    cupo: 1,
    ahora,
  });
  assert.deepStrictEqual(p.enviar.map((x) => x.username), ['D']);
  assert.deepStrictEqual(p.manana.map((x) => x.username), ['E', 'F']);
  assert.deepStrictEqual(p.omitidos.map((x) => [x.username, x.motivo]), [['A', 'por_confirmar'], ['B', 'acuerdo'], ['C', 'reciente']]);
  assert.match(p.omitidos[2].detalle, /hace 3 días/);
});
