// Autorización de los endpoints de pagos (alcance por conjunto y por cuenta).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const a = require(path.join(dist, 'payments/payments-access.js'));

const datos = {
  'mirror/usuarios': {
    adm: { rol: 'admin', conjunto: 'Conjunto A' },
    vig: { rol: 'vigilante', conjunto: 'Conjunto A' },
    ana: { rol: 'propietario', conjunto: 'Conjunto A' },
    beto: { rol: 'propietario', conjunto: 'Conjunto A' },
    zoe: { rol: 'propietario', conjunto: 'Conjunto B' },
  },
  'mirror/pagos': {
    p1: { usuario: 'ana', estado: 'Pendiente' },
    p2: { usuario: 'zoe', estado: 'Pendiente' },
  },
};
const firebase = { isEnabled: () => true, liveVal: async (p) => datos[p] ?? null };
const req = (sub, rol) => ({ user: { sub, rol } });
const prohibido = (p) => assert.rejects(p, (e) => e.getStatus() === 403);

test('un propietario no puede pedir los pagos globales con ?superAdmin=true', async () => {
  const r = await a.alcanceDePagos(req('ana', 'propietario'), firebase, { conjunto: '', superAdmin: 'true' });
  assert.deepEqual(r, { conjunto: 'Conjunto A', isSuperAdmin: false });
});

test('conjunto vacío = el propio, nunca todos', async () => {
  const r = await a.alcanceDePagos(req('adm', 'admin'), firebase, { conjunto: '' });
  assert.equal(r.conjunto, 'Conjunto A');
  assert.equal(r.isSuperAdmin, false);
});

test('el admin no puede leer otro conjunto', async () => {
  await prohibido(a.alcanceDePagos(req('adm', 'admin'), firebase, { conjunto: 'Conjunto B' }));
});

test('las listas del conjunto no son para residentes; portería sí', async () => {
  await prohibido(a.alcanceDePagos(req('ana', 'propietario'), firebase, {}, { sinResidentes: true }));
  const r = await a.alcanceDePagos(req('vig', 'vigilante'), firebase, {}, { sinResidentes: true });
  assert.equal(r.conjunto, 'Conjunto A');
  await prohibido(a.alcanceDePagos(req('vig', 'vigilante'), firebase, {}, { soloPersonal: true }));
});

test('el superAdmin siempre opera sobre un conjunto (sin vista global)', async () => {
  await assert.rejects(
    () => a.alcanceDePagos(req('root', 'superAdmin'), firebase, { conjunto: '', superAdmin: 'true' }),
    /Elige un conjunto/,
  );
  const r = await a.alcanceDePagos(req('root', 'superAdmin'), firebase, { conjunto: 'Conjunto B', superAdmin: 'true' });
  assert.deepEqual(r, { conjunto: 'Conjunto B', isSuperAdmin: false });
});
  assert.deepEqual(r, { conjunto: '', isSuperAdmin: true });
});

test('sin guard JWT (modo legado) no se restringe', async () => {
  const r = await a.alcanceDePagos({}, firebase, { conjunto: '', superAdmin: 'true' });
  assert.equal(r.isSuperAdmin, true);
});

test('cuenta: el propietario solo ve la suya; el admin solo las de su conjunto', async () => {
  await a.assertPuedeVerCuenta(req('ana', 'propietario'), firebase, 'ana');
  await prohibido(a.assertPuedeVerCuenta(req('ana', 'propietario'), firebase, 'beto'));
  await a.assertPuedeVerCuenta(req('adm', 'admin'), firebase, 'beto');
  await prohibido(a.assertPuedeVerCuenta(req('adm', 'admin'), firebase, 'zoe'));
});

test('editar/aprobar/eliminar un pago: solo administración del conjunto del pago', async () => {
  await a.assertPuedeAdministrarPago(req('adm', 'admin'), firebase, 'p1');
  await prohibido(a.assertPuedeAdministrarPago(req('adm', 'admin'), firebase, 'p2'));
  await prohibido(a.assertPuedeAdministrarPago(req('ana', 'propietario'), firebase, 'p1'));
  await assert.rejects(a.assertPuedeAdministrarPago(req('adm', 'admin'), firebase, 'nope'), (e) => e.getStatus() === 404);
});
