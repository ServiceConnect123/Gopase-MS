// Consola v2: registro de conexión del WhatsApp global y estado de la pasarela.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const E = require(path.join(dist, 'whatsapp/eventos-global.rules.js'));
const P = require(path.join(dist, 'billing/pasarela-estado.rules.js'));

test('tipo de evento según el código de cierre', () => {
  assert.strictEqual(E.tipoCierre(405), 'rechazo_version');
  assert.strictEqual(E.tipoCierre(401), 'cerrada_por_whatsapp');
  assert.strictEqual(E.tipoCierre(403), 'cerrada_por_whatsapp');
  assert.strictEqual(E.tipoCierre(428), 'caida');
  assert.strictEqual(E.tipoCierre(undefined), 'caida');
  assert.match(E.textoEvento('rechazo_version'), /405/);
  assert.match(E.textoEvento('caida', 515), /515/);
});

test('agrupa eventos repetidos seguidos y deja el más reciente primero', () => {
  let l = [];
  l = E.agregarEvento(l, { ts: 1000, tipo: 'conectado' });
  l = E.agregarEvento(l, { ts: 2000, tipo: 'rechazo_version' });
  l = E.agregarEvento(l, { ts: 3000, tipo: 'rechazo_version' });
  l = E.agregarEvento(l, { ts: 4000, tipo: 'rechazo_version' });
  assert.strictEqual(l.length, 2);
  assert.strictEqual(l[0].tipo, 'rechazo_version');
  assert.strictEqual(l[0].veces, 3);
  assert.strictEqual(l[0].ts, 4000);
  // Lejos en el tiempo: no se agrupa.
  l = E.agregarEvento(l, { ts: 4000 + E.AGRUPAR_EVENTOS_MS + 1, tipo: 'rechazo_version' });
  assert.strictEqual(l.length, 3);
  // Dos conexiones seguidas nunca se agrupan.
  l = E.agregarEvento(l, { ts: 9e9, tipo: 'conectado' });
  l = E.agregarEvento(l, { ts: 9e9 + 1, tipo: 'conectado' });
  assert.strictEqual(l[0].veces, 1);
  assert.strictEqual(l[1].tipo, 'conectado');
});

test('tope de eventos y normalización de lo guardado', () => {
  let l = [];
  for (let i = 0; i < 80; i++) l = E.agregarEvento(l, { ts: i * 1e9, tipo: i % 2 ? 'caida' : 'conectado' });
  assert.strictEqual(l.length, E.MAX_EVENTOS_GLOBAL);
  const n = E.normalizarEventos({ a: { ts: 5, tipo: 'caida' }, b: { ts: 9, tipo: 'conectado', detalle: 'x' }, c: { ts: 'no', tipo: 'caida' }, d: { ts: 1, tipo: 'otro' } });
  assert.deepStrictEqual(n.map((e) => e.ts), [9, 5]);
  assert.strictEqual(n[0].veces, 1);
  assert.deepStrictEqual(E.normalizarEventos(null), []);
});

test('estado de la pasarela: último pago, conjuntos que la usan y último webhook', () => {
  const ahora = Date.parse('2026-12-06T12:00:00Z');
  const facturas = [
    { conjunto: 'Villa Mayra', estado: 'confirmada', concepto: 'Pago electrónico ePayco (ref 1)', revisadoEn: '2026-12-01T10:00:00Z' },
    { conjunto: 'villa mayra ', estado: 'confirmada', concepto: 'x', revisadoPor: 'epayco_webhook', revisadoEn: '2026-11-20T10:00:00Z' },
    { conjunto: 'Torres', estado: 'confirmada', concepto: 'ePayco', creadoEn: '2026-06-01T10:00:00Z' },
    { conjunto: 'Otro', estado: 'pendiente', concepto: 'ePayco', revisadoEn: '2026-12-05T10:00:00Z' },
    { conjunto: 'Otro', estado: 'confirmada', concepto: 'Transferencia', revisadoEn: '2026-12-05T10:00:00Z' },
  ];
  const e = P.estadoPasarela(facturas, { ts: 123, resultado: 'rechazado' }, ahora);
  assert.strictEqual(e.ultimoPago, Date.parse('2026-12-01T10:00:00Z'));
  assert.strictEqual(e.conjuntosUsan, 1);
  assert.strictEqual(e.pagos30d, 2);
  assert.deepStrictEqual(e.ultimoWebhook, { ts: 123, resultado: 'rechazado' });
  const vacio = P.estadoPasarela([], null, ahora);
  assert.deepStrictEqual(vacio, { ultimoPago: null, conjuntosUsan: 0, pagos30d: 0, ultimoWebhook: null });
});
