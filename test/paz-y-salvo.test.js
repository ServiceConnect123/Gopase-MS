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
  assert.strictEqual(R.venceEl(new Date(2026, 11, 11, 12), 30), '2027-01-10');
  assert.strictEqual(R.venceEl(new Date(2026, 11, 11, 12), 999), '2027-01-10', 'fuera de rango = 30 días');
  assert.strictEqual(R.estadoCertificado({ vence: '2026-12-11' }, new Date(2026, 11, 11, 12)), 'vigente', 'vale hasta el último día inclusive');
  assert.strictEqual(R.estadoCertificado({ vence: '2026-12-10' }, new Date(2026, 11, 11, 12)), 'vencido');
  assert.strictEqual(R.estadoCertificado({ vence: '2027-12-10', anulado: true }, new Date(2026, 11, 11, 12)), 'anulado');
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
  usuario: { usuario: 'ana', nombre: 'Ana Ruiz', parcela: 'Casa 12', conjunto: 'Los Pinos', docType: 'CC', docNum: '123' },
  cuenta: { estado: 'al_dia', mesesMora: [] },
  codigosPorAnio: { 2026: 'pppppppppppm' }, actualIdx: 2026 * 12 + 11,
  pagosPorConfirmar: 0, acuerdos: [], cuotasExtra: [],
};

test('expedir: guarda el certificado, reutiliza el vigente y la verificación pública no muestra el nombre completo', async () => {
  const { svc, store } = montar({ datos: datosAlDia });
  const hoy = new Date(2026, 11, 11, 12);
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
  assert.strictEqual((await svc.verificar(a.codigo, new Date(2027, 0, 11, 12))).estado, 'vencido');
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

// ── Firma dibujada en la app ──
const F = require(path.join(__dirname, '../dist/avisos/firma.js'));

test('firma: valida los trazos y dibuja un PNG transparente', async () => {
  assert.strictEqual(F.validarTrazos({ ancho: 600, alto: 200, trazos: [] }).ok, false);
  assert.match(F.validarTrazos({ ancho: 600, alto: 200, trazos: [[[10, 10], [12, 12]]] }).error, /muy corta/);
  assert.strictEqual(F.validarTrazos({ ancho: 5, alto: 200, trazos: [[[1, 1]]] }).ok, false);
  const v = F.validarTrazos({ ancho: 600, alto: 200, trazos: [[[20, 150], [120, 40], [220, 160], [320, 60], [9999, 80]]] });
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.firma.trazos[0][4][0], 600, 'los puntos fuera del lienzo se recortan');
  const png = await F.pngFirma(v.firma);
  assert.match(png, /^data:image\/png;base64,/);
  const meta = await require('sharp')(Buffer.from(png.split(',')[1], 'base64')).metadata();
  assert.ok(meta.hasAlpha && meta.width <= 600 && meta.height <= 200);
});

function montarMarca(inicial = {}) {
  const data = { ...inicial };
  const ref = () => ({
    get: async () => ({ exists: () => true, val: () => data }),
    update: async (v) => Object.assign(data, v),
  });
  const fb = { db: () => ({ ref }), liveValues: async () => [{ id: 'c1', nombre: 'Los Pinos' }] };
  const { AvisosService } = require(path.join(__dirname, '../dist/avisos/avisos.service.js'));
  const svc = new AvisosService(fb, {}, {});
  svc.conjunto = async () => ({ key: 'c1', nombre: 'Los Pinos', driveFolderId: '' });
  return { svc, data };
}
const trazos = { ancho: 600, alto: 200, trazos: [[[20, 150], [120, 40], [220, 160], [320, 60]]] };

test('marca: firmar guarda quién y cuándo; cambiar el firmante borra la firma', async () => {
  const { svc, data } = montarMarca({});
  assert.match((await svc.guardarMarca('Los Pinos', { firmaTrazos: trazos }, { usuario: 'admin1' })).message, /nombre de quien firma/);
  const r = await svc.guardarMarca('Los Pinos', { firmanteNombre: 'Luis Pérez', firmaTrazos: trazos }, { usuario: 'admin1' });
  assert.strictEqual(r.success, true);
  assert.match(data.firma, /^data:image\/png/);
  assert.strictEqual(data.firmaNombre, 'Luis Pérez');
  assert.strictEqual(data.firmaPor, 'admin1');
  await svc.guardarMarca('Los Pinos', { firmanteNombre: 'Luis Pérez', nit: '900' }, { usuario: 'admin1' });
  assert.ok(data.firma, 'guardar otros datos no borra la firma');
  await svc.guardarMarca('Los Pinos', { firmanteNombre: 'Ana Gómez' }, { usuario: 'admin2' });
  assert.strictEqual(data.firma, '', 'otra persona firma: la firma anterior se quita');
  await svc.guardarMarca('Los Pinos', { firmaTrazos: trazos }, { usuario: 'admin2' });
  assert.strictEqual(data.firmaNombre, 'Ana Gómez');
  await svc.guardarMarca('Los Pinos', { firma: '' }, { usuario: 'admin2' });
  assert.strictEqual(data.firma, '');
});
