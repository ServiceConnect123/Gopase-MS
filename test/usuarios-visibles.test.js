// GET /users: qué datos de otros usuarios ve cada rol (OBS-07).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { usuariosVisiblesPara } = require(path.join(dist, 'users/usuarios-visibles.rules.js'));

const persona = (usuario, extra = {}) => ({
  usuario, dato_1: usuario, nombre: usuario.toUpperCase(), rol: 'propietario', parcela: 'Casa 1',
  email: `${usuario}@x.co`, dato_2: `${usuario}@x.co`, docNum: '123', dato_7: '123', docType: 'CC',
  phone: '300', dato_8: '300', placa1: 'ABC123', dato_11: 'ABC123', ...extra,
});
const lista = [
  persona('ana'),
  persona('beto'),
  persona('inq', { rol: 'inquilino', inquilino: { propietario: 'ana' } }),
];

test('admin, personal y superAdmin ven todo; sin actor (modo legado) no se filtra', () => {
  for (const rol of ['admin', 'contador', 'superAdmin']) {
    assert.deepStrictEqual(usuariosVisiblesPara({ uid: 'x', rol }, lista), lista);
  }
  assert.deepStrictEqual(usuariosVisiblesPara(null, lista), lista);
});

test('propietario: ve sus datos y los de su inquilino; de los demás, sin documento, correo, celular ni placas', () => {
  const r = usuariosVisiblesPara({ uid: 'ana', rol: 'propietario' }, lista);
  assert.strictEqual(r[0].docNum, '123');
  assert.strictEqual(r[2].phone, '300'); // su inquilino
  const beto = r[1];
  assert.strictEqual(beto.nombre, 'BETO');
  assert.strictEqual(beto.parcela, 'Casa 1');
  for (const k of ['email', 'dato_2', 'docNum', 'dato_7', 'docType', 'phone', 'dato_8', 'placa1', 'dato_11']) {
    assert.ok(!(k in beto), `no debería ver ${k}`);
  }
  // No modifica la lista original.
  assert.strictEqual(lista[1].docNum, '123');
});

test('inquilino ve los datos de su propietario', () => {
  const r = usuariosVisiblesPara({ uid: 'inq', rol: 'inquilino' }, lista);
  assert.strictEqual(r[0].docNum, '123');
  assert.ok(!('docNum' in r[1]));
});

test('vigilante: celular y placas sí; documento y correo no', () => {
  const r = usuariosVisiblesPara({ uid: 'vig', rol: 'vigilante' }, lista);
  assert.strictEqual(r[1].phone, '300');
  assert.strictEqual(r[1].placa1, 'ABC123');
  assert.ok(!('docNum' in r[1]));
  assert.ok(!('email' in r[1]));
});
