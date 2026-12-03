const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const P = require(path.join(dist, 'payments', 'pdf', 'aportes-pdf.js'));
const M = require(path.join(dist, 'payments', 'pdf', 'pdf-mini.js'));

const fila = (nombre, aportado, enRevision = 0) => ({ nombre, unidad: 'Casa', telefono: '', aportado, pagos: aportado ? 1 : 0, enRevision, ultimoPago: aportado ? '2026-12-03' : '' });

test('participación: cuántos propietarios aportaron del total', () => {
  const p = P.participacion([fila('A', 25000), fila('B', 25000), fila('C', 0, 25000), fila('D', 0)]);
  assert.deepStrictEqual(p, { total: 4, aportaron: 2, revision: 1, sin: 1, pct: 50 });
});

test('dinero en formato colombiano', () => {
  assert.strictEqual(P.dinero(1250000), '$1.250.000');
  assert.strictEqual(P.dinero(0), '$0');
});

test('texto en WinAnsi: tildes y ñ se conservan', () => {
  assert.deepStrictEqual(M.aWinAnsi('Ñá·€'), [0xd1, 0xe1, 0xb7, 0x80]);
});

test('genera un PDF válido con varias páginas', () => {
  const filas = Array.from({ length: 30 }, (_, i) => fila(`Propietario ${i}`, i % 2 ? 25000 : 0));
  const buf = P.pdfAportesRecaudo({ conjunto: 'Conjunto', fondo: 'Piscina', modalidad: 'voluntario', hoy: '2026-12-03', filas, pagos: [], meta: 0, descripcion: 'Voluntario' });
  const s = buf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
  assert.match(s, /\/Count [2-9]/);
});
