// Recordatorio de mora: meses vencidos por persona y mensaje en tres tonos.
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/recordatorio-mora.rules.js'));

const hoy = new Date(2026, 11, 15); // 15 dic 2026 (fuera de la gracia)
const meses = (l) => l.map((m) => `${m.mes} ${m.anio}`);

test('solo meses vencidos (m); ni el mes en curso, ni en revisión, ni los que no aplican', () => {
  // ene-feb no aplica, mar pagado, abr por confirmar, may-nov en mora, dic disponible
  const r = R.mesesEnMora({ 2026: 'nnpcmmmmmmmd' }, hoy, 10);
  assert.deepStrictEqual(meses(r), ['Mayo 2026', 'Junio 2026', 'Julio 2026', 'Agosto 2026', 'Septiembre 2026', 'Octubre 2026', 'Noviembre 2026']);
});

test('desde el último mes pagado hacia adelante (los huecos anteriores no se cobran)', () => {
  // ene-mar sin pagar, abr pagado, may-jul sin pagar, ago por confirmar, sep-nov sin pagar
  const r = R.mesesEnMora({ 2026: 'mmmpmmmcmmmd' }, hoy, 10);
  assert.deepStrictEqual(meses(r), ['Septiembre 2026', 'Octubre 2026', 'Noviembre 2026']);
  // El último pago puede ser del año anterior.
  const a = R.mesesEnMora({ 2025: 'mmmmmmmmmpmm', 2026: 'mmmppppppppd' }, hoy, 10);
  assert.deepStrictEqual(meses(a), []);
  const b = R.mesesEnMora({ 2025: 'pppppppppppm', 2026: 'mmmmmmmmmmmd' }, new Date(2026, 1, 20), 10);
  assert.deepStrictEqual(meses(b), ['Diciembre 2025', 'Enero 2026']);
  // Sin ningún pago: todos los meses vencidos.
  assert.strictEqual(R.mesesEnMora({ 2026: 'mmmmmmmmmmmd' }, hoy, 10).length, 11);
});

test('durante la gracia no cuenta el mes anterior', () => {
  const r = R.mesesEnMora({ 2026: 'ppppppppppmm' }, new Date(2026, 11, 5), 10);
  assert.deepStrictEqual(meses(r), []);
  assert.deepStrictEqual(meses(R.mesesEnMora({ 2026: 'ppppppppppmm' }, new Date(2026, 11, 11), 10)), ['Noviembre 2026']);
});

test('años anteriores y meses en palabras', () => {
  const r = R.mesesEnMora({ 2025: 'ppppppppppmm', 2026: 'mddddddddddd' }, new Date(2026, 1, 20), 10);
  assert.deepStrictEqual(meses(r), ['Noviembre 2025', 'Diciembre 2025', 'Enero 2026']);
  assert.strictEqual(R.textoMeses(r, 2026), 'noviembre 2025 a enero 2026');
  const m = (mes) => ({ mes, anio: 2026 });
  assert.strictEqual(R.textoMeses([m('Noviembre')], 2026), 'noviembre');
  assert.strictEqual(R.textoMeses([m('Octubre'), m('Noviembre')], 2026), 'octubre y noviembre');
  assert.strictEqual(R.textoMeses([m('Julio'), m('Agosto'), m('Septiembre')], 2026), 'julio a septiembre');
  assert.strictEqual(R.textoMeses([m('Marzo'), m('Mayo'), m('Junio')], 2026), 'marzo, mayo y junio');
});

test('mensaje: 1 mes, 2 meses y más de 2 con acuerdo de pago', () => {
  const m = (mes) => ({ mes, anio: 2026 });
  const base = { usuario: 'adolfo', nombre: 'ADOLFO IGLESIAS', cuota: 60000, conjunto: 'Villa Mayra 2 & 3', hoy };
  const uno = R.armarRecordatorio({ ...base, meses: [m('Noviembre')] });
  assert.match(uno, /Adolfo/);
  assert.match(uno, /cuota de \*noviembre\* \(\$60\.000\)/);
  assert.doesNotMatch(uno, /acuerdo/i);
  const dos = R.armarRecordatorio({ ...base, meses: [m('Octubre'), m('Noviembre')] });
  assert.match(dos, /\*octubre y noviembre\* \(\$120\.000\)/);
  assert.doesNotMatch(dos, /acuerdo/i);
  const tres = R.armarRecordatorio({ ...base, meses: [m('Septiembre'), m('Octubre'), m('Noviembre')] });
  assert.match(tres, /\*3 meses pendientes\* \(septiembre a noviembre, \$180\.000\)/);
  assert.match(tres, /acuerdo de pago/);
  assert.match(tres, /Villa Mayra 2 & 3/);
  assert.strictEqual(R.armarRecordatorio({ ...base, meses: [] }), '');
});

test('plantillas editables y saludo que varía por persona (siempre igual para la misma)', () => {
  const m = [{ mes: 'Noviembre', anio: 2026 }];
  const p = R.armarRecordatorio({ usuario: 'x', nombre: 'ana', meses: m, cuota: 50000, conjunto: 'QA', hoy, plantillas: { uno: '{nombre}: debes {meses} ({total}).', dos: '' } });
  assert.strictEqual(p, 'Ana: debes noviembre ($50.000).');
  const saludos = new Set(['a1', 'b2', 'c3', 'd4', 'e5', 'f6', 'g7', 'h8'].map((u) => R.armarRecordatorio({ usuario: u, nombre: 'Ana', meses: m, cuota: 1, conjunto: 'QA', hoy }).split('.')[0]));
  assert.ok(saludos.size > 1);
  const a = R.armarRecordatorio({ usuario: 'a1', nombre: 'Ana', meses: m, cuota: 1, conjunto: 'QA', hoy });
  assert.strictEqual(a, R.armarRecordatorio({ usuario: 'a1', nombre: 'Ana', meses: m, cuota: 1, conjunto: 'QA', hoy }));
});

test('variables para la vista previa: con aplicarPlantilla dan el mismo mensaje', () => {
  const m = [{ mes: 'Octubre', anio: 2026 }, { mes: 'Noviembre', anio: 2026 }];
  const input = { usuario: 'al', nombre: 'ALFREDO SÁNCHEZ', meses: m, cuota: 60000, conjunto: 'Villa Mayra', hoy };
  const { tipo, variables } = R.variablesRecordatorio(input);
  assert.strictEqual(tipo, 'dos');
  assert.deepStrictEqual([variables.nombre, variables.meses, variables.total, variables.cantidad], ['Alfredo', 'octubre y noviembre', '$120.000', '2']);
  assert.strictEqual(R.aplicarPlantilla(R.PLANTILLAS_MORA.dos, variables), R.armarRecordatorio(input));
  assert.strictEqual(R.aplicarPlantilla('{nombre} {desconocida}', variables), 'Alfredo {desconocida}');
});
