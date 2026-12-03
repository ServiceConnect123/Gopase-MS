// Límites de envío por número de WhatsApp: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const L = require(path.join(dist, 'whatsapp/envio-limites.rules.js'));

const DIA = 24 * 60 * 60 * 1000;
const ahora = Date.parse('2026-12-10T15:00:00Z');

test('envíos masivos: solo los canales soloGopase y soloConjunto', () => {
  assert.strictEqual(L.esMasivo('soloGopase'), true);
  assert.strictEqual(L.esMasivo('soloConjunto'), true);
  assert.strictEqual(L.esMasivo('gopase'), false);
  assert.strictEqual(L.esMasivo('conjunto'), false);
});

test('el día se cuenta en hora de Colombia', () => {
  // 03:00 UTC del 11 = 22:00 del 10 en Colombia.
  assert.strictEqual(L.diaColombia(Date.parse('2026-12-11T03:00:00Z')), '2026-12-10');
  assert.strictEqual(L.diaColombia(Date.parse('2026-12-11T06:00:00Z')), '2026-12-11');
});

test('calentamiento: 20% la primera semana y sube por semanas', () => {
  assert.strictEqual(L.factorCalentamiento(null, ahora), 1);
  assert.strictEqual(L.factorCalentamiento(ahora - 2 * DIA, ahora), 0.2);
  assert.strictEqual(L.factorCalentamiento(ahora - 8 * DIA, ahora), 0.4);
  assert.strictEqual(L.factorCalentamiento(ahora - 15 * DIA, ahora), 0.7);
  assert.strictEqual(L.factorCalentamiento(ahora - 30 * DIA, ahora), 1);
  // Fecha configurada a futuro: calienta desde ya.
  assert.strictEqual(L.factorCalentamiento(ahora + DIA, ahora), 0.2);
});

test('límites del número global son menores que los de un conjunto', () => {
  const g = L.limitesDeSesion('__default__', { ahora });
  const c = L.limitesDeSesion('conjunto ejemplo', { ahora });
  assert.deepStrictEqual(g, { topeDia: 60, topeMasivoDia: 25 });
  assert.deepStrictEqual(c, { topeDia: 250, topeMasivoDia: 150 });
  const gCalentando = L.limitesDeSesion('__default__', { ahora, calentarDesde: ahora - DIA });
  assert.deepStrictEqual(gCalentando, { topeDia: 12, topeMasivoDia: 5 });
});

test('el sub-tope masivo nunca supera el tope diario', () => {
  const l = L.limitesDeSesion('x', { ahora, base: { conjunto: { topeDia: 10, topeMasivoDia: 50 } } });
  assert.strictEqual(l.topeMasivoDia, 10);
});

test('puedeEnviarHoy respeta el tope diario y el masivo', () => {
  const l = { topeDia: 10, topeMasivoDia: 4 };
  assert.deepStrictEqual(L.puedeEnviarHoy({ total: 3, masivo: 3 }, l, true), { ok: true });
  assert.strictEqual(L.puedeEnviarHoy({ total: 4, masivo: 4 }, l, true).ok, false);
  // Un mensaje uno a uno sí sale aunque se haya agotado el cupo masivo.
  assert.deepStrictEqual(L.puedeEnviarHoy({ total: 4, masivo: 4 }, l, false), { ok: true });
  assert.match(L.puedeEnviarHoy({ total: 10, masivo: 4 }, l, false).motivo, /tope diario/);
});

test('pausa masiva: mínimo garantizado y hasta el doble', () => {
  assert.strictEqual(L.pausaMasiva(45000, 0), 45000);
  assert.strictEqual(L.pausaMasiva(45000, 1), 90000);
  assert.strictEqual(L.pausaMasiva(0, 0.5), 1500);
});

test('numeroEnv usa el defecto con valores inválidos', () => {
  assert.strictEqual(L.numeroEnv('30', 60), 30);
  assert.strictEqual(L.numeroEnv('', 60), 60);
  assert.strictEqual(L.numeroEnv('-5', 60), 60);
  assert.strictEqual(L.numeroEnv(undefined, 60), 60);
});
