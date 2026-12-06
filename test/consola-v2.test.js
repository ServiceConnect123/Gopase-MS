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

const A = require(path.join(dist, 'agente/agente.rules.js'));
const H = 3_600_000;

test('horas de día entre dos momentos (7 a. m. a 9 p. m., Colombia)', () => {
  // 6 dic 2026, 12:00 UTC = 7:00 a. m. en Colombia.
  const sieteAm = Date.UTC(2026, 11, 6, 12);
  assert.strictEqual(A.msDeDiaEntre(sieteAm, sieteAm + 3 * H), 3 * H);
  // De 8 p. m. a 9 a. m. del día siguiente: 1 h + 2 h.
  const ochoPm = sieteAm + 13 * H;
  assert.strictEqual(A.msDeDiaEntre(ochoPm, ochoPm + 13 * H), 3 * H);
  // Toda la noche: 0.
  const diezPm = sieteAm + 15 * H;
  assert.strictEqual(A.msDeDiaEntre(diezPm, diezPm + 8 * H), 0);
  assert.strictEqual(A.msDeDiaEntre(5, 1), 0);
});

test('salud: "sin mensajes" cuenta solo horas de día y avisa si no se pueden leer', () => {
  const OP = { sinMensajesMs: 3 * H, maxCaidasHora: 0, silencioCaidasMs: 3 * H, soloDeDia: true, maxFallosDescifradoHora: 3 };
  const diezPm = Date.UTC(2026, 11, 7, 3); // 10 p. m. del 6 dic en Colombia
  // Toda la noche sin chats: no avisa.
  let r = A.revisarSaludGlobal({ conectado: true, ultimoPrivado: diezPm, caidas: [] }, A.ESTADO_SALUD_INICIAL, diezPm + 9 * H, OP);
  assert.strictEqual(r.avisos.length, 0);
  // A las 10 a. m. (3 h de día): avisa una vez.
  r = A.revisarSaludGlobal({ conectado: true, ultimoPrivado: diezPm, caidas: [] }, r.estado, diezPm + 12 * H, OP);
  assert.strictEqual(r.avisos.length, 1);
  assert.match(r.avisos[0], /3 h de día/);
  r = A.revisarSaludGlobal({ conectado: true, ultimoPrivado: diezPm, caidas: [] }, r.estado, diezPm + 13 * H, OP);
  assert.strictEqual(r.avisos.length, 0);

  // Mensajes que no se pueden leer: 3 en una hora avisan, y se calla 3 h.
  const t = diezPm + 14 * H;
  const s = { conectado: true, ultimoPrivado: t, caidas: [], fallosDescifrado: [t - 50 * 60_000, t - 20 * 60_000, t - 60_000] };
  let d = A.revisarSaludGlobal(s, A.ESTADO_SALUD_INICIAL, t, OP);
  assert.strictEqual(d.avisos.length, 1);
  assert.match(d.avisos[0], /no pudo leer 3 mensajes/);
  d = A.revisarSaludGlobal(s, d.estado, t + 60_000, OP);
  assert.strictEqual(d.avisos.length, 0);
  // Sin la opción, no avisa (compatibilidad).
  assert.strictEqual(A.revisarSaludGlobal(s, A.ESTADO_SALUD_INICIAL, t, { ...OP, maxFallosDescifradoHora: 0 }).avisos.length, 0);
});

test('estado de recepción para la consola', () => {
  const base = { conectado: true, msSinChatsDeDia: 0, umbralMsDia: 3 * H, fallosUltimaHora: 0 };
  assert.strictEqual(E.estadoRecepcion(base), 'ok');
  assert.strictEqual(E.estadoRecepcion({ ...base, msSinChatsDeDia: 3 * H }), 'sin_chats');
  assert.strictEqual(E.estadoRecepcion({ ...base, fallosUltimaHora: 3, msSinChatsDeDia: 9 * H }), 'no_descifra');
  assert.strictEqual(E.estadoRecepcion({ ...base, conectado: false }), 'desconocido');
  assert.strictEqual(E.estadoRecepcion({ ...base, umbralMsDia: 0, msSinChatsDeDia: 99 * H }), 'ok');
  assert.match(E.textoEvento('no_descifra'), /no se pudo leer/);
});
