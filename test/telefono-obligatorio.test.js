// WhatsApp obligatorio en los usuarios: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const T = require(path.join(dist, 'users/telefono.rules.js'));

test('sin número: es obligatorio', () => {
  assert.match(T.errorWhatsapp(''), /obligatorio/);
  assert.match(T.errorWhatsapp(undefined), /obligatorio/);
  assert.match(T.errorWhatsapp('  -  '), /obligatorio/);
});

test('menos de 10 dígitos no sirve', () => {
  assert.match(T.errorWhatsapp('300123'), /10 dígitos/);
});

test('celular colombiano con o sin indicativo y con espacios', () => {
  assert.strictEqual(T.errorWhatsapp('3001234567'), null);
  assert.strictEqual(T.errorWhatsapp('+57 300 123 4567'), null);
  assert.strictEqual(T.errorWhatsapp('(300) 123-4567'), null);
});

test('demasiados dígitos', () => {
  assert.match(T.errorWhatsapp('1234567890123456'), /demasiados/);
});
