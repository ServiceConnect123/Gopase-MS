// Pagos duplicados: el tipo de recaudo separa los grupos.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { claveDuplicado } = require(path.join(dist, 'payments/duplicados.rules.js'));

test('Administración y recaudo extra del mismo mes no son el mismo grupo', () => {
  const a = claveDuplicado({ usuario: 'jose', concepto: 'Administración Diciembre 2026', tipoRecaudo: 'Administración' });
  const b = claveDuplicado({ usuario: 'jose', concepto: 'Recaudo extra Diciembre 2026', tipoRecaudo: 'Recaudo extra' });
  assert.notStrictEqual(a.key, b.key);
  assert.strictEqual(b.fondo, 'Recaudo extra');
});

test('mismo usuario, mes, año y tipo sí es el mismo grupo (sin tipo = Administración)', () => {
  const a = claveDuplicado({ usuario: 'jose', concepto: 'Administración Diciembre 2026' });
  const b = claveDuplicado({ usuario: 'jose', concepto: 'administración diciembre 2026', tipoRecaudo: 'Administracion' });
  assert.strictEqual(a.key, b.key);
  assert.strictEqual(a.mes, 'Diciembre');
  assert.strictEqual(a.anio, '2026');
});
