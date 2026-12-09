// Pasarela de pagos de cada conjunto (ePayco): llaves, cifrado, firma y decisión del pago.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const r = require(path.join(__dirname, '../dist/pasarelas/pasarelas.rules.js'));
const c = require(path.join(__dirname, '../dist/pasarelas/pasarela-crypto.js'));

const LLAVES = {
  customerId: '1234567',
  publicKey: 'a72e3f9c41d06b5e8f2a7c1d9e4b6a03',
  privateKey: '9f1c2b7e5a3d8e0f4c6b1a2d7e9f3c5b',
  pKey: '4d2e91bc7a4d2e91bc7a4d2e91bc7a4d2e91bc7a',
};

test('las llaves bien copiadas pasan; los espacios pegados se quitan', () => {
  const ll = r.normalizarLlavesEpayco({ ...LLAVES, publicKey: `  ${LLAVES.publicKey}\n` });
  assert.strictEqual(ll.publicKey, LLAVES.publicKey);
  assert.deepStrictEqual(r.validarLlavesEpayco(ll), { ok: true, errores: {} });
});

test('cada llave mala dice qué falla', () => {
  const v = r.validarLlavesEpayco(r.normalizarLlavesEpayco({ customerId: 'abc', publicKey: 'corta', privateKey: '', pKey: LLAVES.pKey }));
  assert.strictEqual(v.ok, false);
  assert.match(v.errores.customerId, /solo números/);
  assert.match(v.errores.publicKey, /formato/);
  assert.match(v.errores.privateKey, /Falta/);
  assert.strictEqual(v.errores.pKey, undefined);
  const iguales = r.validarLlavesEpayco({ ...LLAVES, privateKey: LLAVES.publicKey });
  assert.match(iguales.errores.privateKey, /igual a la pública/);
});

test('el cifrado devuelve lo mismo y no deja la llave en claro', () => {
  const secreto = 'una-llave-de-servidor-bien-larga';
  const guardado = c.cifrar(JSON.stringify({ privateKey: LLAVES.privateKey }), secreto);
  assert.ok(!guardado.includes(LLAVES.privateKey));
  assert.strictEqual(JSON.parse(c.descifrar(guardado, secreto)).privateKey, LLAVES.privateKey);
  assert.throws(() => c.descifrar(guardado, 'otra-llave-de-servidor-larga'));
  assert.throws(() => c.cifrar('x', 'corta'), /PASARELAS_SECRET_KEY/);
  assert.strictEqual(c.cifradoDisponible(''), false);
});

test('la firma del webhook se valida con las llaves del conjunto', () => {
  const body = { x_ref_payco: '123', x_transaction_id: '987', x_amount: '120000', x_currency_code: 'COP' };
  body.x_signature = r.firmaEpayco({ customerId: LLAVES.customerId, pKey: LLAVES.pKey, ref: '123', transactionId: '987', amount: '120000', currency: 'COP' });
  assert.strictEqual(r.firmaEpaycoValida(body, LLAVES), true);
  assert.strictEqual(r.firmaEpaycoValida({ ...body, x_amount: '1' }, LLAVES), false, 'monto alterado');
  assert.strictEqual(r.firmaEpaycoValida(body, { customerId: '999', pKey: LLAVES.pKey }), false, 'otro comercio');
  assert.strictEqual(r.firmaEpaycoValida({ ...body, x_signature: '' }, LLAVES), false, 'sin firma');
});

test('decidir el pago: confirma, rechaza, espera o lo marca inválido', () => {
  const cobro = { conjuntoKey: 'conj1', invoice: 'GPABC', monto: 120000 };
  const ok = { estado: 'aceptada', monto: 120000, extra1: 'conj1', extra2: 'GPABC', customerId: '1234567' };
  assert.deepStrictEqual(r.decidirPago(ok, cobro, '1234567'), { accion: 'confirmar' });
  assert.strictEqual(r.decidirPago({ ...ok, estado: 'Rechazada' }, cobro, '1234567').accion, 'rechazar');
  assert.strictEqual(r.decidirPago({ ...ok, estado: 'pendiente' }, cobro, '1234567').accion, 'esperar');
  assert.strictEqual(r.decidirPago({ ...ok, extra1: 'otro' }, cobro, '1234567').accion, 'invalido');
  assert.strictEqual(r.decidirPago({ ...ok, extra2: 'GPOTRO' }, cobro, '1234567').accion, 'invalido');
  assert.strictEqual(r.decidirPago({ ...ok, customerId: '555' }, cobro, '1234567').accion, 'invalido');
  assert.strictEqual(r.decidirPago({ ...ok, monto: 60000 }, cobro, '1234567').accion, 'invalido');
});

test('el administrador nunca ve llaves privadas; los residentes solo ven si hay pago en producción', () => {
  const reg = {
    proveedor: 'epayco', modo: 'prod', activa: true, customerId: LLAVES.customerId, publicKey: LLAVES.publicKey,
    secretos: 'v1:x:y:z', ultimos4: { privateKey: 'f3c5', pKey: 'bc7a' },
    historial: { a: { accion: 'Conectada', por: 'admin', at: '2026-12-09T10:00:00Z' }, b: { accion: 'Desconectada', por: 'admin', at: '2026-12-01T10:00:00Z' } },
  };
  const admin = r.estadoParaAdmin(reg);
  assert.strictEqual(admin.privateKey, '••••••••f3c5');
  assert.ok(!JSON.stringify(admin).includes(LLAVES.privateKey));
  assert.ok(!JSON.stringify(admin).includes('v1:x:y:z'));
  assert.strictEqual(admin.historial[0].accion, 'Conectada', 'lo más reciente primero');
  assert.deepStrictEqual(r.estadoPublico(reg), { activa: true, proveedor: 'epayco' });
  assert.strictEqual(r.estadoPublico({ ...reg, modo: 'test' }).activa, false);
  assert.strictEqual(r.estadoPublico({ ...reg, activa: false }).activa, false);
  assert.strictEqual(r.estadoPublico(null).activa, false);
});
