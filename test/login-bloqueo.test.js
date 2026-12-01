// Mensaje para una cuenta deshabilitada (OBS-31): el inquilino con el acceso
// retirado ve el motivo, no "Credenciales incorrectas".
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { mensajeCuentaDeshabilitada } = require(path.join(dist, 'auth/login-bloqueo.rules.js'));

test('inquilino con acceso retirado: dice que fue retirado', () => {
  const m = mensajeCuentaDeshabilitada({ rol: 'inquilino', inquilino: { propietario: 'ana', revocado: true } });
  assert.match(m, /retirado/);
  assert.doesNotMatch(m, /Credenciales/);
});

test('inquilino sin datos de arriendo: mensaje de acceso retirado', () => {
  assert.match(mensajeCuentaDeshabilitada({ rol: 'Inquilino' }), /inquilino/);
});

test('otros roles o sin perfil: cuenta desactivada', () => {
  assert.match(mensajeCuentaDeshabilitada({ rol: 'propietario' }), /desactivada/);
  assert.match(mensajeCuentaDeshabilitada(null), /desactivada/);
});
