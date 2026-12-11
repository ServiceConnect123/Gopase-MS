// Paz y salvo: quién lo recibe, el PDF, el consecutivo y la verificación pública.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const R = require(path.join(__dirname, '../dist/paz-y-salvo/paz-y-salvo.rules.js'));
const { pdfPazYSalvo } = require(path.join(__dirname, '../dist/paz-y-salvo/paz-y-salvo-pdf.js'));
const { PazYSalvoService } = require(path.join(__dirname, '../dist/paz-y-salvo/paz-y-salvo.service.js'));

const base = { estadoCuenta: 'al_dia', mesesMora: 0, pagosPorConfirmar: 0, acuerdos: [], cuotasExtra: [] };

test('al día, sin pendientes ni acuerdo: elegible', () => {
  const r = R.evaluarElegibilidad(base);
  assert.strictEqual(r.elegible, true);
  assert.deepStrictEqual(r.motivos, []);
});

test('en mora, en revisión, por confirmar: no', () => {
  assert.strictEqual(R.evaluarElegibilidad({ ...base, estadoCuenta: 'en_mora', mesesMora: 2 }).motivos[0].texto, 'Debes 2 meses de administración.');
  const rev = R.evaluarElegibilidad({ ...base, estadoCuenta: 'en_revision', pagosPorConfirmar: 1 });
  assert.strictEqual(rev.elegible, false);
  assert.deepStrictEqual(rev.motivos.map((m) => m.motivo), ['en_revision'], 'el pago por confirmar no se repite');
  assert.strictEqual(R.evaluarElegibilidad({ ...base, pagosPorConfirmar: 2 }).motivos[0].motivo, 'por_confirmar', 'un pago de otro concepto por confirmar también bloquea');
});

test('con acuerdo de pago activo no se da (aunque esté al día)', () => {
  const r = R.evaluarElegibilidad({ ...base, estadoCuenta: 'con_acuerdo', acuerdos: [{ estado: 'activo' }] });
  assert.strictEqual(r.elegible, false);
  assert.strictEqual(r.motivos[0].motivo, 'acuerdo');
  assert.strictEqual(R.evaluarElegibilidad({ ...base, acuerdos: [{ estado: 'cumplido' }, { estado: 'cancelado' }] }).elegible, true, 'acuerdos terminados no cuentan');
});

test('cobros extra: cuotas vencidas o en revisión bloquean; las que no han vencido no', () => {
  assert.strictEqual(R.evaluarElegibilidad({ ...base, cuotasExtra: [{ fondo: 'Fachada', estado: 'pendiente' }, { fondo: 'Fachada', estado: 'pagada' }] }).elegible, true);
  const r = R.evaluarElegibilidad({ ...base, cuotasExtra: [{ fondo: 'Fachada', estado: 'vencida' }] });
  assert.strictEqual(r.motivos[0].texto, 'Tienes cuotas pendientes de Fachada.');
});

test('pagado hasta: último mes pagado seguido, con adelantos', () => {
  const actual = 2026 * 12 + 11; // diciembre 2026
  assert.strictEqual(R.pagadoHasta({ 2026: 'ppppppppppp' + 'm' }, actual), 2026 * 12 + 10, 'noviembre');
  assert.strictEqual(R.pagadoHasta({ 2026: 'pppppppppppp', 2027: 'ppm' }, actual), 2027 * 12 + 1, 'pagó hasta febrero de 2027');
  assert.strictEqual(R.pagadoHasta({ 2026: 'nnnnnnnnnnnm' }, actual), null, 'nunca ha pagado');
  assert.strictEqual(R.nombreMes(2027 * 12 + 1), 'Febrero 2027');
});

test('código: 8 caracteres sin letras confusas, se acepta escrito de cualquier forma', () => {
  const c = R.nuevoCodigo();
  assert.match(c, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.strictEqual(R.codigoValido(c.toLowerCase().replace('-', ' ')), c);
  assert.strictEqual(R.codigoValido('ABCD-EFG0'), null, 'el 0 no existe en el alfabeto');
  assert.strictEqual(R.numeroCertificado(2026, 7), 'PS-2026-0007');
});

test('vigencia y estado del certificado', () => {
  assert.strictEqual(R.venceEl(new Date(2026, 11, 11), 30), '2027-01-10');
  assert.strictEqual(R.venceEl(new Date(2026, 11, 11), 999), '2027-01-10', 'fuera de rango = 30 días');
  assert.strictEqual(R.estadoCertificado({ vence: '2026-12-11' }, new Date(2026, 11, 11)), 'vigente', 'vale hasta el último día inclusive');
  assert.strictEqual(R.estadoCertificado({ vence: '2026-12-10' }, new Date(2026, 11, 11)), 'vencido');
  assert.strictEqual(R.estadoCertificado({ vence: '2027-12-10', anulado: true }, new Date(2026, 11, 11)), 'anulado');
  assert.strictEqual(R.nombreReservado('Ana María Rojas Díaz'), 'Ana M. R. D.');
  assert.strictEqual(R.fechaLarga('2026-12-11'), '11 de diciembre de 2026');
});

test('PDF: se genera con logo y QR, y lleva el número y el código', () => {
  const logo = { ancho: 2, alto: 2, rgb: Buffer.alloc(12, 200), alfa: Buffer.alloc(4, 255) };
  const pdf = pdfPazYSalvo({
    conjunto: 'Conjunto Los Pinos', nit: '900.123.456-7', direccion: 'Calle 1 # 2-3', logo, color: '#0E7C75',
    numero: 'PS-2026-0001', codigo: 'ABCD-EFGH', unidad: 'Casa 12', propietario: 'Ana Ruiz', documento: 'CC 123',
    conceptos: [{ concepto: 'Cuotas de administración', estado: 'Pagadas hasta noviembre 2026' }],
    expedido: '2026-12-11', vence: '2027-01-10', firmante: { nombre: 'Luis Pérez', cargo: 'Administrador' },
    qr: [[true, false], [false, true]], urlVerificacion: 'gopasehome.site/verificar/ABCD-EFGH',
  });
  const s = pdf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.includes('/Subtype /Image') && s.includes('/SMask'), 'incrusta el logo con transparencia');
  assert.ok(s.includes('/XObject << /Im0'), 'la página referencia la imagen');
  assert.ok(s.includes('Paz y salvo PS-2026-0001') || s.includes('FEFF'), 'título del documento');
});

// ── Servicio con Firebase y pagos falsos ──
function montar({ datos, marca = {} } = {}) {
  const store = {};
  const conteo = {};
  const ref = (p) => ({
    get: async () => ({ exists: () => p in store, val: () => store[p] }),
    set: async (v) => { store[p] = v; },
    update: async (v) => { store[p] = { ...(store[p] || {}), ...v }; },
    transaction: async (fn) => { conteo[p] = fn(conteo[p]); return { snapshot: { val: () => conteo[p] } }; },
  });
  const fb = {
    db: () => ({ ref }),
    liveValues: async (ruta) => Object.entries(store).filter(([k]) => k.startsWith(ruta + '/')).map(([, v]) => v),
  };
  const payments = { datosPazYSalvo: async () => datos };
  const avisos = { marca: async () => ({ conjunto: 'Los Pinos', logoConjunto: '', vigenciaPazYSalvo: 30, ...marca }) };
  const svc = new PazYSalvoService(fb, payments, avisos, { get: () => 'https://gopasehome.site' });
  return { svc, store };
}

const datosAlDia = {
  usuario: { usuario: 'ana', nombre: 'Ana Ruiz', parcela: 'Casa 12', conjunto: 'Los Pinos', documentType: 'CC', documentNumber: '123' },
  cuenta: { estado: 'al_dia', mesesMora: [] },
  codigosPorAnio: { 2026: 'pppppppppppm' }, actualIdx: 2026 * 12 + 11,
  pagosPorConfirmar: 0, acuerdos: [], cuotasExtra: [],
};

test('expedir: guarda el certificado, reutiliza el vigente y la verificación pública no muestra el nombre completo', async () => {
  const { svc, store } = montar({ datos: datosAlDia });
  const hoy = new Date(2026, 11, 11);
  const a = await svc.expedir('ana', { por: 'ana', rol: 'propietario' }, hoy);
  assert.strictEqual(a.numero, 'PS-2026-0001');
  assert.strictEqual(a.vence, '2027-01-10');
  assert.ok(Buffer.from(a.base64, 'base64').toString('latin1').startsWith('%PDF'));
  const b = await svc.expedir('ana', { por: 'ana', rol: 'propietario' }, hoy);
  assert.strictEqual(b.codigo, a.codigo, 'mientras esté vigente se entrega el mismo');
  const c = await svc.expedir('ana', { por: 'admin', rol: 'admin', solicitadoPara: 'Venta' }, hoy);
  assert.notStrictEqual(c.codigo, a.codigo, 'otro propósito = certificado nuevo');
  assert.strictEqual(c.numero, 'PS-2026-0002');
  assert.strictEqual(Object.keys(store).filter((k) => k.startsWith('mirror/pazysalvo/')).length, 2);

  const v = await svc.verificar(a.codigo.toLowerCase(), hoy);
  assert.strictEqual(v.valido, true);
  assert.strictEqual(v.propietario, 'Ana R.');
  assert.strictEqual(v.unidad, 'Casa 12');
  assert.strictEqual(v.valor, undefined);
  assert.strictEqual((await svc.verificar(a.codigo, new Date(2027, 0, 11))).estado, 'vencido');
  await svc.anular(a.codigo, 'admin');
  assert.strictEqual((await svc.verificar(a.codigo, hoy)).estado, 'anulado');
  assert.strictEqual((await svc.verificar('ZZZZ-ZZZZ', hoy)).valido, false);
});

test('expedir: con acuerdo activo o en mora responde 400 con los motivos y no guarda nada', async () => {
  const { svc, store } = montar({ datos: { ...datosAlDia, cuenta: { estado: 'con_acuerdo', mesesMora: [] }, acuerdos: [{ estado: 'activo' }] } });
  await assert.rejects(() => svc.expedir('ana', { por: 'ana', rol: 'propietario' }), (e) => {
    assert.strictEqual(e.getStatus(), 400);
    assert.strictEqual(e.getResponse().motivos[0].motivo, 'acuerdo');
    return true;
  });
  assert.strictEqual(Object.keys(store).length, 0);
  const est = await svc.estado('ana');
  assert.strictEqual(est.elegible, false);
  assert.strictEqual(est.vigente, null);
});
