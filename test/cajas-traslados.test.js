// Cajas y traslados entre cajas: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'payments/cajas.rules.js'));

const propias = new Set(['fondo de reserva', 'fachada']);
const traslado = (fondo, fondoDestino, monto, extra = {}) => ({ tipo: 'Traslado', fondo, fondoDestino, ubicacion: String(monto), ...extra });

test('un fondo sin caja propia vive en la caja general', () => {
  assert.strictEqual(R.cajaDeFondo('Administración', propias), R.CAJA_GENERAL);
  assert.strictEqual(R.cajaDeFondo('Donaciones', propias), R.CAJA_GENERAL);
  assert.strictEqual(R.cajaDeFondo('', propias), R.CAJA_GENERAL);
  assert.strictEqual(R.cajaDeFondo('Fondo de Reserva', propias), 'fondo de reserva');
});

test('un traslado resta al origen y suma al destino; el total no cambia', () => {
  const d = R.deltasTraslado(traslado('Fondo de reserva', 'Administración', 2000000), propias);
  assert.deepStrictEqual(d, { 'fondo de reserva': -2000000, general: 2000000 });
  assert.strictEqual(Object.values(d).reduce((a, b) => a + b, 0), 0);
});

test('entre dos fondos de la caja general no mueve saldo', () => {
  assert.deepStrictEqual(R.deltasTraslado(traslado('Administración', 'Donaciones', 500000), propias), {});
});

test('neto de traslados por caja', () => {
  const ts = [traslado('Fondo de reserva', 'Administración', 2000000), traslado('Administración', 'Fachada', 300000)];
  assert.strictEqual(R.netoTrasladosCaja(ts, R.CAJA_GENERAL, propias), 1700000);
  assert.strictEqual(R.netoTrasladosCaja(ts, 'fachada', propias), 300000);
  assert.strictEqual(R.netoTrasladosCaja(ts, 'fondo de reserva', propias), -2000000);
});

test('validar traslado: saldo, cajas distintas, motivo y monto', () => {
  const base = { desde: 'fondo de reserva', hacia: 'general', monto: 1000, motivo: 'Nómina', saldoOrigen: 5000, origenRestringido: false };
  assert.strictEqual(R.validarTraslado(base), null);
  assert.match(R.validarTraslado({ ...base, hacia: 'fondo de reserva' }), /distintas/);
  assert.match(R.validarTraslado({ ...base, monto: 0 }), /mayor que 0/);
  assert.match(R.validarTraslado({ ...base, motivo: '  ' }), /motivo/);
  assert.match(R.validarTraslado({ ...base, monto: 6000 }), /saldo suficiente/);
});

test('validar traslado: caja restringida pide acta; préstamo pide fecha', () => {
  const base = { desde: 'fondo de reserva', hacia: 'general', monto: 1000, motivo: 'Nómina', saldoOrigen: 5000, origenRestringido: true };
  assert.match(R.validarTraslado(base), /acta/);
  assert.strictEqual(R.validarTraslado({ ...base, soporte: 'https://drive/acta.pdf' }), null);
  assert.match(R.validarTraslado({ ...base, soporte: 'x', prestamo: true }), /devolver/);
  assert.strictEqual(R.validarTraslado({ ...base, soporte: 'x', prestamo: true, fechaDevolucion: '2027-03-31' }), null);
});

test('préstamos pendientes y reverso de devolución', () => {
  const p1 = traslado('Fondo de reserva', 'Administración', 2000000, { id: 'a', prestamo: true, fecha: '2026-12-03', descripcion: 'Nómina', conjunto: 'X' });
  const p2 = traslado('Fondo de reserva', 'Administración', 100, { id: 'b', prestamo: true, devuelto: true });
  const t3 = traslado('Administración', 'Fachada', 100, { id: 'c' });
  const pend = R.prestamosPendientes([p1, p2, t3, { tipo: 'Gasto', prestamo: true }]);
  assert.deepStrictEqual(pend.map((r) => r.id), ['a']);
  const rev = R.reversoDePrestamo(p1, '2027-01-10', 'admin');
  assert.strictEqual(rev.fondo, 'Administración');
  assert.strictEqual(rev.fondoDestino, 'Fondo de reserva');
  assert.strictEqual(rev.ubicacion, '2000000');
  assert.strictEqual(rev.devuelveA, 'a');
  assert.strictEqual(rev.tipo, 'Traslado');
  // El reverso deja los saldos como estaban.
  const ida = R.deltasTraslado(p1, propias);
  const vuelta = R.deltasTraslado(rev, propias);
  assert.strictEqual(ida.general + vuelta.general, 0);
});

// ---- OBS-36: el saldo en caja no depende del año consultado ----
test('saldo total igual en 2026 y 2027 con meses pagados por adelantado; recaudo por fondo = Ingresos', async () => {
  const { PaymentsService } = require(path.join(dist, 'payments/payments.service.js'));
  const pago = (concepto, valor, extra = {}) => ({ usuario: 'uno', concepto, valor: String(valor), estado: 'Confirmado', fecha: '2026-12-08', tipoRecaudo: 'Administración', ...extra });
  const datos = {
    'mirror/usuarios': [{ usuario: 'uno', rol: 'propietario', conjunto: 'A' }],
    'mirror/pagos': [
      pago('Administración Noviembre 2026', 60000),
      pago('Administración Diciembre 2026', 60000),
      pago('Administración Enero 2027', 60000),
      pago('Administración Febrero 2027', 60000),
      pago('Administración Marzo 2027', 60000, { estado: 'Pendiente' }),
      pago('Fachada · Cuota 1 de 3 · 2027', 100000, { tipoRecaudo: 'Fachada' }),
    ],
  };
  const reportes = [
    { tipo: 'Gasto', fecha: '2026-12-01', ubicacion: '25000', fondo: 'Administración' },
    traslado('Fachada', 'Administración', 30000, { fecha: '2026-12-09' }),
  ];
  const firebase = { isEnabled: () => true, liveVersion: () => 1, liveValues: async (p) => datos[p] || [] };
  const fondos = [{ nombre: 'Administración', esDefault: true }, { nombre: 'Fachada', cajaPropia: true }];
  const svc = new PaymentsService(firebase, {}, { list: async () => reportes }, { list: async () => fondos });
  const [a, b] = [await svc.getFinanceSummary('A', 2026, false), await svc.getFinanceSummary('A', 2027, false)];

  assert.strictEqual(a.totals.saldoTotal, 245000); // 240.000 − 25.000 + 30.000
  assert.strictEqual(b.totals.saldoTotal, a.totals.saldoTotal, 'no cambia con el año elegido');
  assert.strictEqual(a.cajas[0].saldoTotal, 70000);
  assert.strictEqual(b.cajas[0].saldoTotal, 70000);
  assert.strictEqual(a.totals.saldoCaja, 125000, 'el cierre del año sigue sin los anticipos');

  const admin = (r) => r.porFondo.find((f) => f.esDefault).recaudado;
  assert.strictEqual(admin(a), a.totals.totalIncome);
  assert.strictEqual(admin(b), b.totals.totalIncome);
  assert.deepStrictEqual([admin(a), admin(b)], [120000, 120000]);
});
