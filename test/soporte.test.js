// Soporte: estados del caso, cierre automático, límites y vista del admin.
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const R = require(path.join(__dirname, '../dist/soporte/soporte.rules.js'));

test('número visible del caso', () => {
  assert.strictEqual(R.codigoCaso(142), 'SOP-0142');
  assert.strictEqual(R.codigoCaso(12345), 'SOP-12345');
});

test('normaliza valores desconocidos', () => {
  assert.strictEqual(R.normEstado('ESPERA'), 'espera');
  assert.strictEqual(R.normEstado('x'), 'abierto');
  assert.strictEqual(R.normTipo('dinero'), 'error');
  assert.strictEqual(R.normPrioridad('Urgente'), 'urgente');
  assert.strictEqual(R.normPrioridad(''), 'normal');
});

test('plazo de primera respuesta por prioridad', () => {
  const base = '2026-12-07T12:00:00.000Z';
  assert.strictEqual(R.venceRespuesta(base, 'urgente'), '2026-12-07T14:00:00.000Z');
  assert.strictEqual(R.venceRespuesta(base, 'alta'), '2026-12-07T20:00:00.000Z');
  assert.strictEqual(R.venceRespuesta(base, 'normal'), '2026-12-08T12:00:00.000Z');
});

test('validación del caso nuevo', () => {
  assert.match(R.validarNuevo({ asunto: '', descripcion: 'x' }), /asunto/);
  assert.match(R.validarNuevo({ asunto: 'a', descripcion: '  ' }), /qué pasó/);
  assert.match(R.validarNuevo({ asunto: 'a'.repeat(121), descripcion: 'x' }), /120/);
  assert.strictEqual(R.validarNuevo({ asunto: 'Pagos', descripcion: 'Detalle' }), null);
});

test('estado tras un mensaje del admin', () => {
  assert.strictEqual(R.estadoTrasMensaje('espera', 'admin'), 'revision');
  assert.strictEqual(R.estadoTrasMensaje('resuelto', 'admin'), 'revision');
  assert.strictEqual(R.estadoTrasMensaje('abierto', 'admin'), 'abierto');
  assert.strictEqual(R.estadoTrasMensaje('cerrado', 'admin'), 'cerrado');
});

test('estado tras un mensaje de soporte', () => {
  assert.strictEqual(R.estadoTrasMensaje('abierto', 'soporte'), 'revision');
  assert.strictEqual(R.estadoTrasMensaje('revision', 'soporte', { accion: 'pedir_info' }), 'espera');
  assert.strictEqual(R.estadoTrasMensaje('revision', 'soporte', { accion: 'resolver' }), 'resuelto');
  // Una nota interna nunca cambia el estado (ni siquiera con acción).
  assert.strictEqual(R.estadoTrasMensaje('abierto', 'soporte', { interno: true, accion: 'resolver' }), 'abierto');
});

test('caso cerrado no admite mensajes', () => {
  assert.strictEqual(R.puedeEscribir('cerrado').ok, false);
  assert.strictEqual(R.puedeEscribir('espera').ok, true);
});

test('confirmar y reabrir desde el admin', () => {
  assert.deepStrictEqual(R.accionAdmin('resuelto', 'confirmar'), { ok: true, estado: 'cerrado' });
  assert.strictEqual(R.accionAdmin('revision', 'confirmar').ok, false);
  assert.deepStrictEqual(R.accionAdmin('resuelto', 'reabrir'), { ok: true, estado: 'revision' });
  assert.deepStrictEqual(R.accionAdmin('cerrado', 'reabrir'), { ok: true, estado: 'revision' });
  assert.strictEqual(R.accionAdmin('espera', 'reabrir').ok, false);
});

test('cierre automático a los 5 días', () => {
  const ahora = Date.parse('2026-12-20T12:00:00Z');
  assert.strictEqual(R.debeCerrarse({ estado: 'resuelto', resueltoEn: '2026-12-14T12:00:00Z' }, ahora), true);
  assert.strictEqual(R.debeCerrarse({ estado: 'resuelto', resueltoEn: '2026-12-16T12:00:00Z' }, ahora), false);
  assert.strictEqual(R.debeCerrarse({ estado: 'espera', esperaDesde: '2026-12-01T00:00:00Z' }, ahora), true);
  assert.strictEqual(R.debeCerrarse({ estado: 'revision', esperaDesde: '2026-12-01T00:00:00Z' }, ahora), false);
  assert.strictEqual(R.debeCerrarse({ estado: 'resuelto' }, ahora), false);
});

test('marcas de fecha al cambiar de estado', () => {
  const t = '2026-12-07T13:00:00.000Z';
  assert.deepStrictEqual(R.marcasDeEstado('espera', t), { esperaDesde: t, resueltoEn: null, cerradoEn: null });
  assert.deepStrictEqual(R.marcasDeEstado('revision', t), { esperaDesde: null, resueltoEn: null, cerradoEn: null });
});

test('evidencia: tipos y tamaño', () => {
  assert.strictEqual(R.tipoEvidencia('captura.PNG'), 'imagen');
  assert.strictEqual(R.tipoEvidencia('x', 'application/pdf'), 'pdf');
  assert.strictEqual(R.tipoEvidencia('datos.xlsx'), null);
  assert.strictEqual(R.bytesDeBase64('data:image/png;base64,AAAA'), 3);
  assert.strictEqual(R.bytesDeBase64('AAA='), 2);
});

test('el admin no ve notas internas', () => {
  const caso = {
    id: '1',
    noLeidosSoporte: 3,
    mensajes: [
      { id: 'a', texto: 'hola', interno: false },
      { id: 'b', texto: 'nota del equipo', interno: true },
    ],
  };
  const v = R.vistaAdmin(caso);
  assert.deepStrictEqual(v.mensajes.map((m) => m.id), ['a']);
  assert.strictEqual('noLeidosSoporte' in v, false);
});
