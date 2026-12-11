// Rol contador: solo consulta. El ReadOnlyGuard bloquea sus escrituras salvo
// sesión/perfil, anuncios, soporte y el asistente de Finanzas.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { ReadOnlyGuard } = require(path.join(__dirname, '../dist/auth/read-only.guard.js'));
const reglas = require(path.join(__dirname, '../dist/roles/roles-rules.js'));

const guard = new ReadOnlyGuard({ getAllAndOverride: () => false });
const ctx = (method, ruta, user) => ({
  getType: () => 'http',
  getHandler: () => null,
  getClass: () => null,
  switchToHttp: () => ({ getRequest: () => ({ method, route: { path: ruta }, user }) }),
});
const contador = { rol: 'contador', sub: 'conta1' };

test('contador: lee todo lo que su rol permite (GET)', () => {
  assert.equal(guard.canActivate(ctx('GET', '/payments/admin-list', contador)), true);
  assert.equal(guard.canActivate(ctx('GET', '/payments/recaudos-balances-export', contador)), true);
});

test('contador: no confirma, registra ni edita', () => {
  for (const [m, r] of [['POST', '/payments/review'], ['POST', '/payments'], ['PUT', '/payments/:id'], ['DELETE', '/funds/:id'], ['POST', '/users'], ['POST', '/billing/pagar']]) {
    assert.throws(() => guard.canActivate(ctx(m, r, contador)), /solo consulta/, `${m} ${r}`);
  }
});

test('contador: sí cambia su clave, pide soporte y pregunta al asistente de Finanzas', () => {
  assert.equal(guard.canActivate(ctx('POST', '/auth/change-password', contador)), true);
  assert.equal(guard.canActivate(ctx('PUT', '/profile', contador)), true);
  assert.equal(guard.canActivate(ctx('POST', '/soporte/casos', contador)), true);
  assert.equal(guard.canActivate(ctx('POST', '/payments/finance-chat', contador)), true);
});

test('otros roles siguen igual', () => {
  assert.equal(guard.canActivate(ctx('POST', '/payments/review', { rol: 'admin' })), true);
  assert.throws(() => guard.canActivate(ctx('POST', '/payments/review', { rol: 'admin', suspendido: true })), /suspendido/);
});

test('contador es rol del sistema con sus 4 vistas', () => {
  assert.ok(reglas.esRolSistema('Contador'));
  assert.deepEqual(reglas.ROL_CONTADOR.permissions.map((p) => p.path).sort(), reglas.VISTAS_CONTADOR.slice().sort());
  assert.equal(reglas.limpiarPermisos(reglas.ROL_CONTADOR.permissions).length, 4);
});
