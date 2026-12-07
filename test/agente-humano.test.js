// Ritmo humano del agente: tiempo de escritura y burbujas.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const H = require(path.join(dist, 'agente/humano.rules.js'));

test('tiempo de escritura: crece con el largo, con mínimo y tope', () => {
  assert.strictEqual(H.tiempoEscritura('', 0.5), H.ESCRITURA_BASE_MS);
  const corto = H.tiempoEscritura('Hola Wilmer', 0.5);
  const medio = H.tiempoEscritura('x'.repeat(100), 0.5);
  assert.ok(corto < medio);
  assert.strictEqual(H.tiempoEscritura('x'.repeat(5000), 1), H.ESCRITURA_MAX_MS);
  // Variación de ±15 %.
  const a = H.tiempoEscritura('x'.repeat(60), 0);
  const b = H.tiempoEscritura('x'.repeat(60), 1);
  assert.ok(b > a);
});

test('respuestas cortas o sin párrafos van en un solo mensaje', () => {
  assert.deepStrictEqual(H.dividirRespuesta('  Hola, ¿en qué te ayudo?  '), ['Hola, ¿en qué te ayudo?']);
  const sinParrafos = 'x'.repeat(400);
  assert.deepStrictEqual(H.dividirRespuesta(sinParrafos), [sinParrafos]);
  assert.deepStrictEqual(H.dividirRespuesta(''), []);
});

test('respuestas largas se parten por párrafos, máximo 3 burbujas, sin perder texto', () => {
  const ps = ['Hola Wilmer, revisé tu cuenta.', 'a'.repeat(150), 'b'.repeat(150), 'c'.repeat(150), 'd'.repeat(40)];
  const texto = ps.join('\n\n');
  const partes = H.dividirRespuesta(texto);
  assert.ok(partes.length >= 2 && partes.length <= H.MAX_BURBUJAS);
  assert.strictEqual(partes.join('\n\n'), texto);
  partes.forEach((p) => assert.ok(p.trim().length > 0));
});
