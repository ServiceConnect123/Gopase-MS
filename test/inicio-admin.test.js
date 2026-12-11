// GET /home/inicio-admin: el Inicio de la administración en una sola petición.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { HomeController } = require(path.join(__dirname, '../dist/home/home.controller.js'));

function montar() {
  const llamadas = [];
  const home = { getDashboard: async (p) => { llamadas.push(['dashboard', p]); return { role: p.role, usuarios: [], counts: { total: 0, alDia: 0, pendientes: 0 } }; } };
  const payments = {
    getFinanceSummary: async (c, y) => { llamadas.push(['finance', c, y]); return { totals: { saldoCaja: 5 }, movimientos: [1] }; },
    getDeudoresMora: async (c) => { llamadas.push(['mora', c]); return [{ usuario: 'a' }]; },
    getPaymentsList: async (c, y) => { llamadas.push(['lista', c, y]); return [{ id: 1, estado: 'Pendiente' }, { id: 2, estado: 'Confirmado' }]; },
  };
  const cuota = { getConfig: async (c) => { llamadas.push(['cuota', c]); return { success: true, data: { esperado: 100 } }; } };
  const firebase = { isEnabled: () => true, liveVal: async () => ({ adm: { conjunto: 'Villa' }, prop: { conjunto: 'Villa' } }) };
  return { ctrl: new HomeController(home, firebase, payments, cuota), llamadas };
}

test('admin: usa SU conjunto aunque pida otro, y trae todo en una respuesta', async () => {
  const { ctrl, llamadas } = montar();
  const r = await ctrl.inicioAdmin({ user: { sub: 'adm', rol: 'admin' } }, 'OtroConjunto', '2026', 'Diciembre', 'adm');
  assert.strictEqual(r.conjunto, 'Villa');
  assert.ok(llamadas.every((l) => l[1] === 'Villa' || l[1]?.complex === 'Villa'), 'todas las partes con el conjunto propio');
  assert.strictEqual(r.dashboard.role, 'admin');
  assert.deepStrictEqual(r.finance, { success: true, totals: { saldoCaja: 5 }, movimientos: [1] });
  assert.strictEqual(r.mora.success, true);
  assert.ok(r.mora.plantillas, 'mismas plantillas que debtors-mora');
  assert.strictEqual(r.cuotaConfig.data.esperado, 100);
  assert.deepStrictEqual(r.porConfirmar.data.map((x) => x.id), [1]);
  assert.ok(llamadas.some((l) => l[0] === 'lista' && l[2] === 0), 'por confirmar de todos los años');
});

test('superAdmin: exige conjunto; propietario no puede', async () => {
  const { ctrl } = montar();
  await assert.rejects(() => ctrl.inicioAdmin({ user: { sub: 'root', rol: 'superAdmin' } }, ''), /Elige un conjunto/);
  const r = await ctrl.inicioAdmin({ user: { sub: 'root', rol: 'superAdmin' } }, 'Villa', '2026');
  assert.strictEqual(r.dashboard.role, 'superAdmin');
  await assert.rejects(() => ctrl.inicioAdmin({ user: { sub: 'prop', rol: 'propietario' } }, 'Villa'), /Solo la administración/);
});

test('si una parte falla, las demás llegan', async () => {
  const { ctrl } = montar();
  ctrl.payments.getDeudoresMora = async () => { throw new Error('boom'); };
  const r = await ctrl.inicioAdmin({ user: { sub: 'adm', rol: 'admin' } }, '', '2026');
  assert.deepStrictEqual(r.mora, { success: false, message: 'boom' });
  assert.strictEqual(r.finance.success, true);
});
