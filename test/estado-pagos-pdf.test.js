const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const E = require(path.join(dist, 'payments', 'pdf', 'estado-pagos-pdf.js'));

const p = (m2, m1, actual, alDia) => ({ nombre: 'X', parcela: '1', usuario: 'x', m2, m1, actual, alDia });
const datos = {
  conjunto: 'Conjunto', generadoEl: '2026-12-03', graciaActiva: true, diasGracia: 10,
  meses: [{ label: 'Octubre 2026' }, { label: 'Noviembre 2026' }, { label: 'Diciembre 2026' }],
  propietarios: [
    p('Pagado', 'Pagado', 'Pendiente', true),
    p('Pendiente', 'Pendiente', 'Pendiente', false),
    p('Pagado', 'Pendiente', 'Pendiente', false),
    p('N/A', 'Pendiente', 'Pendiente', false),
  ],
};

test('grupos por gravedad: 2 meses, 1 mes, al día', () => {
  assert.deepStrictEqual(datos.propietarios.map(E.grupoDe), ['aldia', 'dos', 'uno', 'uno']);
});

test('resumen: al día, deben y cumplimiento por mes sin contar N/A', () => {
  const r = E.resumenEstado(datos);
  assert.strictEqual(r.alDia, 1);
  assert.strictEqual(r.deben, 3);
  assert.strictEqual(r.dos, 1);
  assert.strictEqual(r.uno, 2);
  assert.strictEqual(r.porMes[0].exigibles, 3);
  assert.strictEqual(r.porMes[0].pagaron, 2);
  assert.strictEqual(r.porMes[0].pct, 67);
});

test('genera un PDF válido', () => {
  const s = E.pdfEstadoPagos(datos).toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
});
