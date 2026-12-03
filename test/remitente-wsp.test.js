// Desde qué número sale cada mensaje (GoPase o el del conjunto).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { sesionesCandidatas, CLAVE_GOPASE } = require(path.join(dist, 'whatsapp/remitente.rules.js'));

test('conjunto: primero el número del conjunto y luego el de GoPase', () => {
  assert.deepStrictEqual(sesionesCandidatas('villa mayra', 'conjunto'), ['villa mayra', CLAVE_GOPASE]);
  assert.deepStrictEqual(sesionesCandidatas('villa mayra'), ['villa mayra', CLAVE_GOPASE]);
});

test('gopase: primero el número de GoPase y luego el del conjunto', () => {
  assert.deepStrictEqual(sesionesCandidatas('villa mayra', 'gopase'), [CLAVE_GOPASE, 'villa mayra']);
});

test('soloConjunto: nunca usa el número de GoPase', () => {
  assert.deepStrictEqual(sesionesCandidatas('villa mayra', 'soloConjunto'), ['villa mayra']);
  assert.deepStrictEqual(sesionesCandidatas('', 'soloConjunto'), []);
  assert.deepStrictEqual(sesionesCandidatas(CLAVE_GOPASE, 'soloConjunto'), []);
});

test('sin conjunto: solo el número de GoPase', () => {
  assert.deepStrictEqual(sesionesCandidatas('', 'conjunto'), [CLAVE_GOPASE]);
  assert.deepStrictEqual(sesionesCandidatas('', 'gopase'), [CLAVE_GOPASE]);
});

test('soloGopase: los envíos masivos de la plataforma salen solo por el número global', () => {
  assert.deepStrictEqual(sesionesCandidatas('los robles', 'soloGopase'), [CLAVE_GOPASE]);
  assert.deepStrictEqual(sesionesCandidatas('', 'soloGopase'), [CLAVE_GOPASE]);
});
