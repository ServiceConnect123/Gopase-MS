// Bandeja de chats del WhatsApp global (consola del superadmin).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const B = require(path.join(dist, 'whatsapp/bandeja-global.rules.js'));
const C = require(path.join(dist, 'consola/consola.rules.js'));

test('agrega mensajes y deja solo los más recientes', () => {
  let l = [];
  for (let i = 1; i <= 5; i++) l = B.agregarMensajes(l, [{ r: 'u', t: `m${i}`, ts: i }], 3);
  assert.deepStrictEqual(l.map((m) => m.t), ['m3', 'm4', 'm5']);
  // Lo guardado como objeto en RTDB también se lee; lo que no es mensaje se descarta.
  const desdeObjeto = B.agregarMensajes({ a: { r: 'a', t: 'hola', ts: 1 }, b: { r: 'x', t: 'no', ts: 2 }, c: null }, []);
  assert.deepStrictEqual(desdeObjeto, [{ r: 'a', t: 'hola', ts: 1 }]);
});

test('el autor «por» solo queda en mensajes de una persona de GoPase', () => {
  const l = B.agregarMensajes([], [
    { r: 'h', t: 'Te ayudo', ts: 1, por: 'wilmer' },
    { r: 'a', t: 'Soy el agente', ts: 2, por: 'nadie' },
  ]);
  assert.strictEqual(l[0].por, 'wilmer');
  assert.strictEqual(l[1].por, undefined);
});

test('vista previa: imagen sin texto y textos largos', () => {
  assert.strictEqual(B.vistaPrevia({ t: '', img: true }), '📷 Imagen');
  assert.strictEqual(B.vistaPrevia({ t: 'pago', img: true }), '📷 pago');
  assert.strictEqual(B.vistaPrevia({ t: 'x'.repeat(200) }).length, 120);
});

test('el resumen conserva teléfono y nombre si el mensaje nuevo no los trae', () => {
  const a = B.metaTras(null, '573001112233@s.whatsapp.net', '573001112233', 'Ana', { r: 'u', t: 'hola', ts: 10 });
  const b = B.metaTras(a, '573001112233@s.whatsapp.net', '', '', { r: 'a', t: 'Hola Ana', ts: 20 });
  assert.strictEqual(b.telefono, '573001112233');
  assert.strictEqual(b.nombre, 'Ana');
  assert.strictEqual(b.ultimoAutor, 'a');
  assert.strictEqual(b.ultimoTs, 20);
});

test('quién atiende el chat', () => {
  const base = { registrado: true, casoAbierto: false, pausaHasta: 0, agenteActivo: true, ahora: 1000 };
  assert.strictEqual(B.quienAtiende(base), 'agente');
  assert.strictEqual(B.quienAtiende({ ...base, registrado: false }), 'sin_agente');
  assert.strictEqual(B.quienAtiende({ ...base, casoAbierto: true, pausaHasta: 5000 }), 'espera_persona');
  assert.strictEqual(B.quienAtiende({ ...base, pausaHasta: 5000 }), 'persona');
  assert.strictEqual(B.quienAtiende({ ...base, pausaHasta: 500 }), 'agente');
  assert.strictEqual(B.quienAtiende({ ...base, agenteActivo: false }), 'apagado');
});

test('lista de chats: más reciente primero, datos del usuario y teléfono enmascarado', () => {
  const usuarios = [
    { usuario: 'ana', nombre: 'Ana Pérez', phone: '3001112233', rol: 'propietario', conjunto: 'Villa Mayra' },
    { usuario: 'root', nombre: 'Super', phone: '3009998877', rol: 'superAdmin' },
  ];
  const metas = {
    '573001112233@s_whatsapp_net': { jid: '573001112233@s.whatsapp.net', telefono: '573001112233', nombre: 'Anita', ultimoTs: 10, ultimo: 'hola', ultimoAutor: 'u' },
    '573009998877@s_whatsapp_net': { jid: '573009998877@s.whatsapp.net', telefono: '573009998877', ultimoTs: 30, ultimo: 'prueba', ultimoAutor: 'u' },
    '573005550000@s_whatsapp_net': { jid: '573005550000@s.whatsapp.net', telefono: '573005550000', nombre: 'Desconocido', ultimoTs: 20, ultimo: 'info', ultimoAutor: 'u' },
  };
  const casos = { c1: { chat: '573001112233@s.whatsapp.net' }, c2: { chat: '573001112233@s.whatsapp.net', estado: 'respondido' } };
  const l = C.listarChats(metas, { usuarios, pausas: {}, abiertos: C.casosAbiertosPorChat(casos), agenteActivo: true, ahora: 100 });
  assert.deepStrictEqual(l.map((c) => c.ultimoTs), [30, 20, 10]);
  const ana = l.find((c) => c.usuario === 'ana');
  assert.strictEqual(ana.nombre, 'Ana Pérez');
  assert.strictEqual(ana.conjunto, 'Villa Mayra');
  assert.strictEqual(ana.telefono4, '…2233');
  assert.strictEqual(ana.casosAbiertos, 1);
  assert.strictEqual(ana.atiende, 'espera_persona');
  // El superadmin y los números no registrados no tienen agente.
  assert.strictEqual(l[0].atiende, 'sin_agente');
  assert.strictEqual(l[1].atiende, 'sin_agente');
  assert.strictEqual(l[1].nombre, 'Desconocido');
});

test('clave de chat válida', () => {
  assert.ok(C.claveChatValida('573001112233@s_whatsapp_net'));
  assert.ok(!C.claveChatValida('a/b'));
  assert.ok(!C.claveChatValida(''));
});
