// Pasarela del conjunto: cuotas extra y aportes en la misma sesión (HU-R3.2)
// y sin recibo automático por WhatsApp.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { PasarelasService } = require(path.join(__dirname, '../dist/pasarelas/pasarelas.service.js'));

function escenario({ falla = false } = {}) {
  const data = {};
  const llamadas = { compuesto: [], borrados: [], recibos: 0 };
  const parts = (p) => String(p || '').split('/').filter(Boolean);
  const getAt = (p) => parts(p).reduce((o, k) => (o == null ? undefined : o[k]), data);
  const setAt = (p, v) => { const ks = parts(p); let o = data; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; o[ks.at(-1)] = v; };
  const ref = (p) => ({
    set: async (v) => setAt(p, v),
    update: async (v) => { for (const [k, x] of Object.entries(v)) setAt(`${p}/${k}`, x); },
    get: async () => ({ exists: () => getAt(p) !== undefined, val: () => getAt(p) }),
    transaction: async (fn) => { const n = fn(getAt(p)); if (n === undefined) return { committed: false }; setAt(p, n); return { committed: true }; },
  });
  const payments = {
    usuarioDe: async () => ({ conjunto: 'Villa' }),
    validarPeriodos: async (_u, periodos) => ({ ok: true, periodos }),
    getPayableMonths: async () => ({ cuota: 200000 }),
    crearPagoCompuesto: async (input) => {
      llamadas.compuesto.push(input);
      if (falla) return { success: false, ids: [], pagos: [], message: 'La cuota 2 de «Fachada» ya está pagada.' };
      const pagos = [
        ...(input.admin?.periodos || []).map((p, i) => ({ id: `a${i}`, concepto: `Administración ${p.mes} ${p.anio}`, valor: String(input.admin.montoPerMonth) })),
        ...input.extras.map((e, i) => ({ id: `e${i}`, concepto: e.cuota ? `${e.fondo} cuota ${e.cuota}` : `Aporte ${e.fondo}`, valor: String(e.cuota ? 150000 : e.monto) })),
      ];
      return { success: true, ids: pagos.map((p) => p.id), pagos };
    },
    deletePayment: async (id) => { llamadas.borrados.push(id); },
  };
  const s = new PasarelasService({ db: () => ({ ref }), isEnabled: () => true }, payments, { getEpaycoConfig: async () => ({ webhookBase: '' }) }, { get: () => '' }, { sendReceipt: async () => { llamadas.recibos++; return { ok: true }; } });
  s.conjuntoDe = async () => ({ key: 'villa', id: 'villa', nombre: 'Villa' });
  s.registro = async () => ({ proveedor: 'wompi', activa: true, modo: 'prod', secretos: 'x', publicKey: 'pub_prod_1' });
  s.secretosDe = () => ({ integrity: 'secreto' });
  return { s, data, llamadas };
}

test('solo cuotas extra y aportes: el monto es la suma de las líneas', async () => {
  const { s, data, llamadas } = escenario();
  const r = await s.crearSesion({ usuario: 'carlos', periodos: [], extras: [{ fondo: 'Fachada', cuota: 2 }, { fondo: 'Navidad', monto: 30000 }] });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.monto, 180000);
  assert.match(r.checkoutUrl, /amount-in-cents=18000000/);
  assert.strictEqual(llamadas.compuesto[0].admin, null);
  assert.strictEqual(llamadas.compuesto[0].estado, 'Procesando');
  // El cobro guarda las líneas extra para volver a crearlas si el pago llega tarde.
  assert.ok(JSON.stringify(data).includes('"extras"'));
});

test('meses y extras juntos en una sola sesión', async () => {
  const { s } = escenario();
  const r = await s.crearSesion({ usuario: 'carlos', periodos: [{ mes: 'Enero', anio: 2027 }], extras: [{ fondo: 'Fachada', cuota: 2 }] });
  assert.strictEqual(r.monto, 350000);
});

test('sin meses ni cobros, o con una línea inválida, no abre la pasarela', async () => {
  const { s } = escenario();
  assert.strictEqual((await s.crearSesion({ usuario: 'carlos', periodos: [], extras: [] })).success, false);
  const e = escenario({ falla: true });
  const r = await e.s.crearSesion({ usuario: 'carlos', periodos: [], extras: [{ fondo: 'Fachada', cuota: 2 }] });
  assert.strictEqual(r.success, false);
  assert.match(r.message, /ya está pagada/);
});

test('recibo: sin envíos automáticos queda para enviar a mano', async () => {
  delete process.env.WSP_ENVIOS_AUTOMATICOS;
  const { s, data, llamadas } = escenario();
  s.enviarRecibo('GP1', ['a0'], { periodos: [], monto: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(llamadas.recibos, 0);
  assert.ok(JSON.stringify(data).includes('"manual"'));
});
