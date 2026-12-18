// Envíos automáticos y masivos por WhatsApp apagados por defecto (refactor de
// diseño, decisión del 17 dic 2026). Solo quedan manuales el comprobante y las
// credenciales.
const test = require('node:test');
const assert = require('node:assert/strict');
const { enviosAutomaticosActivos, MENSAJE_ENVIOS_DESACTIVADOS } = require('../dist/common/envios-wsp');

test('apagados por defecto', () => {
  assert.strictEqual(enviosAutomaticosActivos({}), false);
  assert.strictEqual(enviosAutomaticosActivos({ WSP_ENVIOS_AUTOMATICOS: '' }), false);
  assert.strictEqual(enviosAutomaticosActivos({ WSP_ENVIOS_AUTOMATICOS: 'false' }), false);
});

test('se encienden solo con WSP_ENVIOS_AUTOMATICOS=true', () => {
  assert.strictEqual(enviosAutomaticosActivos({ WSP_ENVIOS_AUTOMATICOS: 'true' }), true);
  assert.strictEqual(enviosAutomaticosActivos({ WSP_ENVIOS_AUTOMATICOS: ' TRUE ' }), true);
});

test('el mensaje explica qué sigue funcionando', () => {
  assert.match(MENSAJE_ENVIOS_DESACTIVADOS, /comprobante/);
  assert.match(MENSAJE_ENVIOS_DESACTIVADOS, /credenciales/);
});
