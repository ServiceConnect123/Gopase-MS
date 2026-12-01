// Mensajes temporales: responder con la misma duración del chat.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { expiracionDe, TemporalesPorChat } = require(path.join(dist, 'whatsapp/temporales.js'));

test('expiracionDe lee contextInfo.expiration (texto, envuelto, imagen) y 0 si no hay', () => {
  assert.strictEqual(expiracionDe({ extendedTextMessage: { text: 'hola', contextInfo: { expiration: 86400 } } }), 86400);
  assert.strictEqual(expiracionDe({ ephemeralMessage: { message: { extendedTextMessage: { text: 'x', contextInfo: { expiration: 604800 } } } } }), 604800);
  assert.strictEqual(expiracionDe({ imageMessage: { caption: 'c', contextInfo: { expiration: 7776000 } } }), 7776000);
  assert.strictEqual(expiracionDe({ conversation: 'hola' }), 0);
  assert.strictEqual(expiracionDe(null), 0);
});

test('TemporalesPorChat: recuerda por chat y desactiva con 0', () => {
  const t = new TemporalesPorChat(2);
  t.anotar('a@lid', 86400);
  t.anotar('573001112233@s.whatsapp.net', 0);
  assert.strictEqual(t.de('a@lid'), 86400);
  assert.strictEqual(t.de('573001112233@s.whatsapp.net'), undefined);
  assert.strictEqual(t.de('x', 'a@lid'), 86400);
  t.anotar('a@lid', 0); // el usuario desactivó los temporales
  assert.strictEqual(t.de('a@lid'), undefined);
  t.anotar('b', 1); t.anotar('c', 2); // tamaño acotado
  assert.strictEqual(t.de('573001112233@s.whatsapp.net'), undefined);
  assert.strictEqual(t.de('c'), 2);
});
