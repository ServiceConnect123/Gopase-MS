const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const dist = process.env.TEST_DIST || path.join(__dirname, '..', 'dist');
const I = require(path.join(dist, 'payments', 'indice-conjunto.rules.js'));
const { pagosDelConjunto } = require(path.join(dist, 'payments', 'pagos-conjunto.rules.js'));

const usuarios = [
  { usuario: 'ana', conjunto: 'Alamos' },
  { usuario: 'beto', conjunto: 'Alamos' },
  { usuario: 'caro', conjunto: 'Robles' },
  { usuario: 'Dani', conjunto: 'Robles' },
  { usuario: 'dani', conjunto: 'Alamos' }, // mismo usuario normalizado en dos conjuntos
  { usuario: 'sin', conjunto: '' },
];
const pagos = [
  { id: 1, usuario: 'ana', conjunto: 'Robles' }, // manda el dueño actual: Alamos
  { id: 2, usuario: 'caro' },
  { id: 3, usuario: 'ANA ' },
  { id: 4, usuario: 'exdueno', conjunto: 'alamos ' }, // huérfano: su conjunto guardado
  { id: 5, usuario: 'exdueno2', conjunto: 'Robles' },
  { id: 6, usuario: 'dani' },
  { id: 7, usuario: 'beto' },
  { id: 8, usuario: 'nadie' }, // huérfano sin conjunto: no es de nadie
];

const ids = (arr) => arr.map((p) => p.id);

test('mismo resultado y orden que pagosDelConjunto para cada conjunto', () => {
  const idx = I.construirIndice(pagos, usuarios);
  for (const c of ['Alamos', 'Robles', 'Otro', 'alamos']) {
    const esperado = pagos.filter(pagosDelConjunto(usuarios, c));
    assert.deepStrictEqual(ids(I.datosDeConjunto(idx, c).pagos), ids(esperado), c);
    assert.deepStrictEqual(
      I.datosDeConjunto(idx, c).usuarios,
      usuarios.filter((u) => (u.conjunto || '') === c),
      c,
    );
  }
});

test('aleatorio: coincide con el filtro completo', () => {
  const conjs = ['A', 'B', 'C', ''];
  for (let k = 0; k < 200; k++) {
    const us = Array.from({ length: 8 }, (_, i) => ({ usuario: `u${i % 6}${i % 3 ? '' : ' '}`, conjunto: conjs[(i * k) % 4] }));
    const ps = Array.from({ length: 30 }, (_, i) => ({ id: i, usuario: `U${(i * 7 + k) % 9}`, conjunto: i % 4 ? conjs[(i + k) % 4] : undefined }));
    const idx = I.construirIndice(ps, us);
    for (const c of ['A', 'B', 'C', 'a']) {
      assert.deepStrictEqual(ids(I.datosDeConjunto(idx, c).pagos), ids(ps.filter(pagosDelConjunto(us, c))));
    }
  }
});

test('por usuario: misma clave exacta que pagosDeUsuario', () => {
  const idx = I.construirIndice(pagos, usuarios);
  assert.deepStrictEqual(ids(idx.porUsuario.get('ana')), [1]);
  assert.deepStrictEqual(ids(idx.porUsuario.get('ANA ')), [3]);
  assert.strictEqual(idx.usuarioPorNombre.get('dani').conjunto, 'Alamos');
});

test('devuelve arrays nuevos (el caller puede mutarlos)', () => {
  const idx = I.construirIndice(pagos, usuarios);
  const a = I.datosDeConjunto(idx, 'Alamos');
  a.pagos.length = 0;
  a.usuarios.length = 0;
  assert.ok(I.datosDeConjunto(idx, 'Alamos').pagos.length > 0);
  assert.ok(I.datosDeConjunto(idx, 'Alamos').usuarios.length > 0);
});
