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

// ---- OBS-35: «Recaudado» del Inicio cuenta la cuota del mes, igual que Pagos ----
const { recaudoAdministracionDelMes } = require(path.join(__dirname, '../dist/payments/recaudo-mes.rules.js'));
const { PaymentsService } = require(path.join(__dirname, '../dist/payments/payments.service.js'));

const pago = (concepto, extra = {}) => ({ usuario: 'uno', concepto, valor: '60000', estado: 'Confirmado', fecha: '2026-12-08', tipoRecaudo: 'Administración', ...extra });

test('solo cuenta la cuota del mes, aunque ese día se pagaran otros meses', () => {
  const pagos = [
    pago('Administración Diciembre 2026'),
    pago('Administración Enero 2027'), // anticipado
    pago('Administración Abril 2026', { usuario: 'dos' }), // atrasado
    pago('Administración Diciembre 2025', { fecha: '2025-12-08' }),
    pago('Administración Diciembre 2026', { usuario: 'dos', estado: 'Pendiente' }),
    pago('Fachada Diciembre 2026', { tipoRecaudo: 'Fachada' }),
  ];
  assert.deepStrictEqual(recaudoAdministracionDelMes(pagos, '2026-12'), { mes: '2026-12', recaudado: 60000 });
});

test('cuenta la cuota del mes pagada por adelantado y los pagos antiguos sin tipo', () => {
  const pagos = [
    pago('Administración Diciembre 2026', { fecha: '2026-09-01' }),
    pago('Administración Diciembre 2026', { usuario: 'dos', tipoRecaudo: undefined }),
  ];
  assert.strictEqual(recaudoAdministracionDelMes(pagos, '2026-12').recaudado, 120000);
  assert.strictEqual(recaudoAdministracionDelMes([], '2026-12').recaudado, 0);
});

test('el resumen financiero lo entrega para el mes en curso', async () => {
  const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 7);
  const [anio, mes] = hoy.split('-').map(Number);
  const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const datos = {
    'mirror/usuarios': [{ usuario: 'uno', rol: 'propietario', conjunto: 'A' }],
    'mirror/pagos': [pago(`Administración ${MESES[mes - 1]} ${anio}`), pago(`Administración ${MESES[mes - 1]} ${anio + 1}`)],
  };
  const firebase = { isEnabled: () => true, liveVersion: () => 1, liveValues: async (p) => datos[p] || [] };
  const svc = new PaymentsService(firebase, {}, { list: async () => [] }, { list: async () => [] });
  const r = await svc.getFinanceSummary('A', anio, false);
  assert.deepStrictEqual(r.administracionMes, { mes: hoy, recaudado: 60000 });
});
