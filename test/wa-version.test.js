// Versión de WhatsApp Web para Baileys (conexiones cerradas con code=405).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { parseWaVersion, resolverWaVersion } = require(path.join(dist, 'whatsapp/wa-version.js'));

test('parseWaVersion acepta comas o puntos y rechaza basura', () => {
  assert.deepStrictEqual(parseWaVersion('2,3000,1027934701'), [2, 3000, 1027934701]);
  assert.deepStrictEqual(parseWaVersion('2.3000.1027934701'), [2, 3000, 1027934701]);
  assert.strictEqual(parseWaVersion(''), null);
  assert.strictEqual(parseWaVersion(undefined), null);
  assert.strictEqual(parseWaVersion('2,3000'), null);
  assert.strictEqual(parseWaVersion('a,b,c'), null);
});

test('WHATSAPP_WEB_VERSION tiene prioridad sobre la consulta', async () => {
  let llamado = false;
  const r = await resolverWaVersion({
    env: '2,3000,1',
    buscadores: [async () => { llamado = true; return { version: [9, 9, 9] }; }],
  });
  assert.deepStrictEqual(r.version, [2, 3000, 1]);
  assert.strictEqual(llamado, false);
});

test('usa el primer buscador que responde bien; salta errores y tiempos agotados', async () => {
  const r = await resolverWaVersion({
    buscadores: [
      async () => { throw new Error('sin red'); },
      () => new Promise(() => {}), // nunca responde
      async () => ({ version: [2, 2413, 1], error: 'falló' }),
      async () => ({ version: [2, 3000, 5], isLatest: true }),
    ],
    timeoutMs: 50,
  });
  assert.deepStrictEqual(r.version, [2, 3000, 5]);
});

test('si nada sirve devuelve null (Baileys usa la suya)', async () => {
  const r = await resolverWaVersion({ env: 'x', buscadores: [async () => undefined], timeoutMs: 20 });
  assert.strictEqual(r, null);
});
