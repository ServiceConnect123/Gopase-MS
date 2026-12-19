// Quién registró y quién confirmó un pago (HU-R2.7: detalle del pago).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { PaymentsService } = require(path.join(__dirname, '../dist/payments/payments.service.js'));

function escenario() {
  const data = {
    mirror: {
      pagos: {},
      usuarios: { carlos: { usuario: 'carlos', nombre: 'Carlos Pérez', rol: 'propietario', parcela: 'Casa 7', conjunto: 'Villa' } },
      conjuntos: {},
    },
  };
  const parts = (p) => String(p || '').split('/').filter(Boolean);
  const getAt = (p) => parts(p).reduce((o, k) => (o == null ? undefined : o[k]), data);
  const setAt = (p, v) => { const ks = parts(p); let o = data; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; o[ks.at(-1)] = JSON.parse(JSON.stringify(v)); };
  const fb = {
    isEnabled: () => true,
    liveVal: async (p) => getAt(p),
    liveValues: async (p) => Object.values(getAt(p) || {}),
    db: () => ({ ref: (p = '') => ({
      get: async () => { const v = getAt(p); return { exists: () => v !== undefined, val: () => v }; },
      update: async (vals) => { for (const [k, v] of Object.entries(vals)) setAt(p ? `${p}/${k}` : k, v); },
    }) }),
  };
  return { data, s: new PaymentsService(fb, {}, {}, {}) };
}

test('createPayments guarda registradoPor con la hora', async () => {
  const { data, s } = escenario();
  const registradoPor = { usuario: 'andrea', nombre: 'Andrea Vargas', rol: 'admin' };
  const r = await s.createPayments({ usuario: 'carlos', montoPerMonth: 1000, year: 2026, estado: 'Confirmado', referencia: 'Efectivo', concepto: 'Pago X', registradoPor });
  const p = data.mirror.pagos[r.ids[0]];
  assert.strictEqual(p.registradoPor.usuario, 'andrea');
  assert.strictEqual(p.registradoPor.nombre, 'Andrea Vargas');
  assert.strictEqual(p.registradoPor.en, p.createdAt);
  // Sin actor no se agrega el campo.
  const r2 = await s.createPayments({ usuario: 'carlos', montoPerMonth: 1, year: 2026, estado: 'Pendiente', referencia: '', concepto: 'Pago Y' });
  assert.strictEqual(data.mirror.pagos[r2.ids[0]].registradoPor, undefined);
});

test('reviewPayment guarda revisadoPor con el estado y la hora', async () => {
  const { data, s } = escenario();
  const r = await s.createPayments({ usuario: 'carlos', montoPerMonth: 1000, year: 2026, estado: 'Pendiente', referencia: 'IMG:x', concepto: 'Pago Z' });
  const id = r.ids[0];
  const rev = await s.reviewPayment({ id, estado: 'Rechazado', motivo: 'No llegó', tipoRechazo: 'no_llego', revisadoPor: { usuario: 'andrea', nombre: 'Andrea Vargas', rol: 'admin' } });
  assert.ok(rev.success);
  const p = data.mirror.pagos[id];
  assert.strictEqual(p.revisadoPor.usuario, 'andrea');
  assert.strictEqual(p.revisadoPor.estado, 'Rechazado');
  assert.strictEqual(p.revisadoPor.en, p.fechaRevision);
});
