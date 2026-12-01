// Usuario único al registrar: no reutilizar el de una cuenta eliminada (OBS-26).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const r = require(path.join(dist, 'users/usuario-unico.rules.js'));

test('usuariosConHistorial junta pagos, acuerdos e inquilinos (en minúsculas)', () => {
  const h = r.usuariosConHistorial(
    [{ usuario: 'QAPropietarioTemporal' }, { usuario: '' }, {}],
    [{ usuario: 'ana' }],
    [{ inquilino: { propietario: 'Beto' } }, { inquilino: null }, {}],
  );
  assert.deepStrictEqual([...h].sort(), ['ana', 'beto', 'qapropietariotemporal']);
});

test('usuarioLibre: libre se conserva; con historial o existente lleva sufijo', () => {
  const vacio = new Set();
  assert.strictEqual(r.usuarioLibre('ana', vacio, vacio), 'ana');
  // Cuenta eliminada con pagos: la nueva no hereda el usuario.
  assert.strictEqual(r.usuarioLibre('qapropietariotemporal', vacio, new Set(['qapropietariotemporal'])), 'qapropietariotemporal2');
  // El sufijo 2 ya existe como perfil y el 3 tiene historial.
  assert.strictEqual(r.usuarioLibre('ana', new Set(['ana2']), new Set(['ana', 'ana3'])), 'ana4');
  // Comparación sin mayúsculas.
  assert.strictEqual(r.usuarioLibre('Ana', vacio, new Set(['ana'])), 'Ana2');
  assert.strictEqual(r.usuarioLibre('', vacio, vacio), null);
  assert.strictEqual(r.usuarioLibre('x', new Set(['x', 'x2']), vacio, 2), null);
});
