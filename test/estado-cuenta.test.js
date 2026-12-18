// Estado de cuenta: la regla única de mora (Pagos, Inicio, reporte, deudores).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/estado-cuenta.rules.js'));

const hoy = new Date(2026, 11, 15); // 15 dic 2026
const idx = (anio, mes) => anio * 12 + mes; // mes 0-11
const meses = (l) => l.map((m) => `${m.mes} ${m.anio}`);
const evaluar = (codigos, desde, extra = {}) =>
  R.evaluarEstadoCuenta({ codigosPorAnio: codigos, desdeIdx: desde, hoy, graciaActiva: false, ...extra });

test('cuenta todos los meses vencidos desde el inicio de cobro, también los huecos viejos', () => {
  // Pagó todo menos marzo: antes salía al día por tener M-1 y M-2.
  const r = evaluar({ 2026: 'ppmppppppppp' }, idx(2026, 0));
  assert.strictEqual(r.estado, 'en_mora');
  assert.deepStrictEqual(meses(r.mesesMora), ['Marzo 2026']);
  assert.strictEqual(r.alDia, false);
});

test('los meses antes del inicio de cobro no cuentan', () => {
  const r = evaluar({ 2026: 'mmmmmmpppppp' }, idx(2026, 6));
  assert.strictEqual(r.estado, 'al_dia');
  assert.strictEqual(r.alDia, true);
});

test('el mes en curso solo se cobra pasada la gracia', () => {
  const codigos = { 2026: 'pppppppppppd' };
  assert.strictEqual(evaluar(codigos, idx(2026, 0), { graciaActiva: true }).estado, 'al_dia');
  const sinGracia = evaluar(codigos, idx(2026, 0), { graciaActiva: false });
  assert.strictEqual(sinGracia.estado, 'en_mora');
  assert.deepStrictEqual(meses(sinGracia.mesesMora), ['Diciembre 2026']);
});

test('un pago por confirmar deja la cuenta en revisión, no en mora', () => {
  const r = evaluar({ 2026: 'ppppppppppcp' }, idx(2026, 0));
  assert.strictEqual(r.estado, 'en_revision');
  assert.strictEqual(r.alDia, true);
  assert.deepStrictEqual(meses(r.mesesRevision), ['Noviembre 2026']);
  // Revisión más un mes vencido: manda la mora.
  assert.strictEqual(evaluar({ 2026: 'ppppppppmpcp' }, idx(2026, 0)).estado, 'en_mora');
});

test('cruza años', () => {
  const r = evaluar({ 2025: 'ppppppppppmp', 2026: 'pppppppppppp' }, idx(2025, 0));
  assert.deepStrictEqual(meses(r.mesesMora), ['Noviembre 2025']);
});

test('acuerdo vigente: los meses cubiertos no cuentan; cuota vencida aparte', () => {
  const codigos = { 2026: 'ppppppmmmppp' };
  const cubre = [{ mes: 'Julio', anio: 2026 }, { mes: 'Agosto', anio: 2026 }, { mes: 'Septiembre', anio: 2026 }];
  const alDia = evaluar(codigos, idx(2026, 0), { acuerdo: { cuotaVencida: false, mesesCubiertos: cubre } });
  assert.strictEqual(alDia.estado, 'con_acuerdo');
  assert.strictEqual(alDia.alDia, true);
  const vencido = evaluar(codigos, idx(2026, 0), { acuerdo: { cuotaVencida: true, mesesCubiertos: cubre } });
  assert.strictEqual(vencido.estado, 'acuerdo_vencido');
  assert.strictEqual(vencido.alDia, false);
  // Un mes vencido que el acuerdo no cubre: en mora.
  const fuera = evaluar({ 2026: 'ppppppmmmpmp' }, idx(2026, 0), { acuerdo: { cuotaVencida: false, mesesCubiertos: cubre } });
  assert.strictEqual(fuera.estado, 'en_mora');
  assert.deepStrictEqual(meses(fuera.mesesMora), ['Noviembre 2026']);
});

test('acuerdoVigente: solo activos y aceptados; cuota vencida con días de gracia', () => {
  const base = { estado: 'activo', abonoInicialEstado: 'pagado', diasGracia: 5, mesesCubiertos: [{ mes: 'Julio', anio: 2026 }] };
  // Cuota que venció el 1 dic + 5 días de gracia: vencida el 15.
  const a = R.acuerdoVigente([{ ...base, cuotas: [{ fechaVencimiento: '2026-12-01', estado: 'pendiente' }] }], hoy);
  assert.strictEqual(a.cuotaVencida, true);
  assert.deepStrictEqual(meses(a.mesesCubiertos), ['Julio 2026']);
  // Dentro de la gracia: no vencida.
  const b = R.acuerdoVigente([{ ...base, cuotas: [{ fechaVencimiento: '2026-12-12', estado: 'pendiente' }] }], hoy);
  assert.strictEqual(b.cuotaVencida, false);
  // Por confirmar en Pagos: no vencida.
  const c = R.acuerdoVigente([{ ...base, cuotas: [{ fechaVencimiento: '2026-11-01', estado: 'en_revision' }] }], hoy);
  assert.strictEqual(c.cuotaVencida, false);
  // Por aceptar, anulado o liquidado: no hay acuerdo vigente.
  assert.strictEqual(R.acuerdoVigente([{ ...base, abonoInicialEstado: 'pendiente', cuotas: [] }], hoy), null);
  assert.strictEqual(R.acuerdoVigente([{ ...base, estado: 'anulado', cuotas: [] }], hoy), null);
  assert.strictEqual(R.acuerdoVigente([{ ...base, estado: 'liquidado', cuotas: [] }], hoy), null);
});

test('mes sin pago vencido: pasados sí, el actual solo sin gracia, futuros no', () => {
  const actual = idx(2026, 11);
  assert.strictEqual(R.mesSinPagoVencido(idx(2026, 10), actual, true), true);
  assert.strictEqual(R.mesSinPagoVencido(actual, actual, true), false);
  assert.strictEqual(R.mesSinPagoVencido(actual, actual, false), true);
  assert.strictEqual(R.mesSinPagoVencido(idx(2027, 0), actual, false), false);
});
