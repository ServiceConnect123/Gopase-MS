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
  t.anotar('s', 'a@lid', 86400);
  t.anotar('s', '573001112233@s.whatsapp.net', 0);
  assert.strictEqual(t.de('s', 'a@lid'), 86400);
  assert.strictEqual(t.de('s', '573001112233@s.whatsapp.net'), undefined);
  assert.strictEqual(t.de('s', 'x', 'a@lid'), 86400);
  t.anotar('s', 'a@lid', 0); // el usuario desactivó los temporales
  assert.strictEqual(t.de('s', 'a@lid'), undefined);
  t.anotar('s', 'b', 1); t.anotar('s', 'c', 2); // tamaño acotado
  assert.strictEqual(t.de('s', '573001112233@s.whatsapp.net'), undefined);
  assert.strictEqual(t.de('s', 'c'), 2);
});

test('TemporalesPorChat: cada sesión (número) tiene su propia duración con el mismo contacto', () => {
  const t = new TemporalesPorChat();
  const pn = '573043604487@s.whatsapp.net';
  t.anotar('__default__', pn, 86400); // chat con el número global: 24 h
  assert.strictEqual(t.de('villa mayra 2 & 3', pn), undefined); // el conjunto no hereda las 24 h
  t.anotar('Villa Mayra 2 & 3', pn, 604800);
  assert.strictEqual(t.de('villa mayra 2 & 3', pn), 604800);
  assert.strictEqual(t.de('__default__', pn), 86400);
});
