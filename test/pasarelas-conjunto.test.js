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
  assert.ok(admin.campos.some((c) => c.valor === '••••••••f3c5'));
  assert.ok(!JSON.stringify(admin).includes(LLAVES.privateKey));
  assert.ok(!JSON.stringify(admin).includes('v1:x:y:z'));
  assert.strictEqual(admin.historial[0].accion, 'Conectada', 'lo más reciente primero');
  assert.deepStrictEqual(r.estadoPublico(reg), { activa: true, proveedor: 'epayco' });
  assert.strictEqual(r.estadoPublico({ ...reg, modo: 'test' }).activa, false);
  assert.strictEqual(r.estadoPublico({ ...reg, activa: false }).activa, false);
  assert.strictEqual(r.estadoPublico(null).activa, false);
  const mp = r.estadoParaAdmin({ proveedor: 'mercadopago', modo: 'prod', activa: true, cuentaId: '998877', secretos: 'v1:a:b:c' });
  assert.deepStrictEqual(mp.campos.map((c) => c.valor), ['ID 998877', 'Crear cobros']);
});

// ----------------------------- Wompi -----------------------------
const WOMPI = {
  publicKey: 'pub_prod_Abc123Def456Ghi789',
  privateKey: 'prv_prod_Xyz987Wvu654Tsr321',
  integrity: 'prod_integrity_Z5mMke9x0k8gpErbDqwrJXMqsI6SFli6',
  events: 'prod_events_Qwe123Rty456Uio789',
};

test('Wompi: las cuatro llaves con su prefijo y del mismo ambiente', () => {
  assert.deepStrictEqual(r.validarLlavesWompi(r.normalizarLlavesWompi({ ...WOMPI, events: ` ${WOMPI.events} ` })), { ok: true, errores: {} });
  const mezcla = r.validarLlavesWompi({ ...WOMPI, privateKey: 'prv_test_Xyz987Wvu654Tsr321' });
  assert.match(mezcla.errores.privateKey, /otro ambiente/);
  const cambiadas = r.validarLlavesWompi({ ...WOMPI, publicKey: WOMPI.privateKey, privateKey: WOMPI.publicKey });
  assert.match(cambiadas.errores.publicKey, /pub_prod_/);
  assert.match(r.validarLlavesWompi({ ...WOMPI, integrity: '' }).errores.integrity, /Falta/);
  assert.strictEqual(r.modoWompi('pub_test_abc'), 'test');
  assert.strictEqual(r.modoWompi(WOMPI.publicKey), 'prod');
});

test('Wompi: firma de integridad igual al ejemplo de su documentación', () => {
  assert.strictEqual(
    r.firmaIntegridadWompi('sk8-438k4-xmxm392-sn2m', 2490000, 'COP', WOMPI.integrity),
    '37c8407747e595535433ef8f6a811d853cd943046624a0ec04662b17bbf33bf5',
  );
});

test('Wompi: el evento solo vale con el checksum del secreto de eventos del conjunto', () => {
  const crypto = require('crypto');
  const body = {
    event: 'transaction.updated',
    data: { transaction: { id: '1234-1610641025-49201', status: 'APPROVED', amount_in_cents: 4490000, reference: 'GPABC' } },
    signature: { properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'] },
    timestamp: 1530291411,
  };
  body.signature.checksum = crypto.createHash('sha256')
    .update(`1234-1610641025-49201APPROVED44900001530291411${WOMPI.events}`).digest('hex').toUpperCase();
  assert.strictEqual(r.eventoWompiValido(body, WOMPI.events), true, 'mayúsculas o minúsculas da igual');
  assert.strictEqual(r.eventoWompiValido(body, 'prod_events_otro'), false, 'otro secreto');
  const alterado = JSON.parse(JSON.stringify(body));
  alterado.data.transaction.amount_in_cents = 100;
  assert.strictEqual(r.eventoWompiValido(alterado, WOMPI.events), false, 'monto alterado');
  assert.strictEqual(r.eventoWompiValido({ ...body, signature: { ...body.signature, checksum: '' } }, WOMPI.events, body.signature.checksum), true, 'checksum en el header');
});

test('estados de Wompi y Mercado Pago: aprobado confirma; rechazado libera; pendiente espera', () => {
  const cobro = { conjuntoKey: 'conj1', invoice: 'GPABC', monto: 44900 };
  assert.strictEqual(r.decidirPago({ estado: 'approved', monto: 44900, extra2: 'GPABC' }, cobro, '').accion, 'confirmar');
  for (const e of ['declined', 'voided', 'error', 'rejected', 'cancelled', 'refunded', 'charged_back']) {
    assert.strictEqual(r.decidirPago({ estado: e, monto: 44900, extra2: 'GPABC' }, cobro, '').accion, 'rechazar', e);
  }
  for (const e of ['pending', 'in_process', 'authorized']) {
    assert.strictEqual(r.decidirPago({ estado: e, monto: 44900, extra2: 'GPABC' }, cobro, '').accion, 'esperar', e);
  }
  // Mercado Pago: el pago debe llegar a la cuenta conectada (collector_id).
  assert.strictEqual(r.decidirPago({ estado: 'approved', monto: 44900, extra2: 'GPABC', customerId: '111' }, cobro, '998877').accion, 'invalido');
});

// ----------------------------- Mercado Pago -----------------------------
test('Mercado Pago: URL de autorización y renovación del permiso', () => {
  const u = new URL(r.urlAutorizacionMP('123', 'https://api.gopase.co/pasarelas/mercadopago/oauth/callback', 'abc'));
  assert.strictEqual(u.searchParams.get('client_id'), '123');
  assert.strictEqual(u.searchParams.get('response_type'), 'code');
  assert.strictEqual(u.searchParams.get('state'), 'abc');
  assert.strictEqual(u.searchParams.get('redirect_uri'), 'https://api.gopase.co/pasarelas/mercadopago/oauth/callback');
  const ahora = Date.parse('2026-12-09T00:00:00Z');
  assert.strictEqual(r.mpPorVencer('2026-12-20T00:00:00Z', ahora), true);
  assert.strictEqual(r.mpPorVencer('2027-06-01T00:00:00Z', ahora), false);
  assert.strictEqual(r.mpPorVencer('', ahora), false);
});
