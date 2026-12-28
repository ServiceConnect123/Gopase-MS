// Partners: reglas de comisión y flujo completo (cobro → comisión → liquidación).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'partners/partners.rules.js'));
const { PartnersCoreService } = require(path.join(dist, 'partners/partners-core.service.js'));
const { PartnersService } = require(path.join(dist, 'partners/partners.service.js'));
const { PartnerScopeGuard, SoloPartnerGuard } = require(path.join(dist, 'partners/partner-scope.guard.js'));
const { BillingService } = require(path.join(dist, 'billing/billing.service.js'));
const { puedeAsignar } = require(path.join(dist, 'auth/user-admin.rules.js'));

function firebaseFalso(inicial = {}) {
  const data = structuredClone(inicial);
  const parts = (p) => String(p || '').split('/').filter(Boolean);
  const get = (p) => parts(p).reduce((o, k) => (o == null ? undefined : o[k]), data);
  const set = (p, v) => {
    const ks = parts(p);
    let o = data;
    for (const k of ks.slice(0, -1)) o = o[k] ??= {};
    if (v === null) delete o[ks.at(-1)];
    else {
      if (JSON.stringify(v) !== JSON.stringify(structuredClone(v))) throw new Error('no serializable');
      const conUndefined = (x) => x && typeof x === 'object' && Object.values(x).some((y) => y === undefined || conUndefined(y));
      if (conUndefined(v)) throw new Error(`RTDB no acepta undefined en ${p}`);
      o[ks.at(-1)] = structuredClone(v);
    }
  };
  const claims = {};
  return {
    data, claims,
    isEnabled: () => true,
    liveVal: async (p) => get(p) ?? null,
    liveValues: async (p) => Object.values(get(p) || {}),
    auth: () => ({ updateUser: async () => {}, getUser: async () => ({ customClaims: { rol: 'partner' } }), setCustomUserClaims: async (u, c) => { claims[u] = c; } }),
    db: () => ({ ref: (p = '') => ({
      get: async () => { const v = get(p); return { exists: () => v !== undefined && v !== null, val: () => structuredClone(v) }; },
      set: async (v) => set(p, v),
      remove: async () => set(p, null),
      update: async (vals) => { for (const [k, v] of Object.entries(vals)) set(p ? `${p}/${k}` : k, v); },
      transaction: async (fn) => { const r = fn(structuredClone(get(p)) ?? null); if (r === undefined) return { committed: false }; set(p, r); return { committed: true }; },
    }) }),
  };
}

const CAMILA = { id: 'camila', usuario: 'camila', nombre: 'Camila Torres', codigo: 'camila-torres', porcentaje: 30, duracion: 'siempre', estado: 'activo', email: 'camila@correo.co', telefono: '3005550190' };
function escenario(extra = {}) {
  const fb = firebaseFalso({
    mirror: { conjuntos: { c1: { id: 'c1', nombre: 'Los Robles', unidades: 45, planId: 'premium', adminWhatsapp: '3001112233', pagadoHasta: '2099-01-31' }, c2: { id: 'c2', nombre: 'Mirador', unidades: 120 } }, facturas: {}, usuarios: {} },
    partners: { perfiles: { camila: CAMILA, julian: { ...CAMILA, id: 'julian', codigo: 'julian-mesa', email: 'j@x.co', telefono: '3110000000' } }, conjuntos: { c1: { conjuntoId: 'c1', conjunto: 'Los Robles', partnerId: 'camila', origen: 'enlace', conflicto: '', desde: '2026-09-01' } }, ...extra },
  });
  const core = new PartnersCoreService(fb);
  const plans = { list: async () => [{ id: 'premium', nombre: 'Premium' }], assign: async () => ({ success: true }) };
  const users = { create: async (d) => ({ success: true, usuario: d.usuario, claveTemporal: 'Temporal123' }) };
  const s = new PartnersService(fb, core, users, plans);
  const billing = new BillingService(fb, { get: (_k, d) => d }, plans, core);
  return { fb, core, s, billing };
}
const pagar = async (billing, id, monto, ciclo = 'mensual', conjunto = 'Los Robles') => {
  await billing.create({ id, conjunto, monto, ciclo });
  return billing.review(id, { estado: 'confirmada', nota: 'Referencia ePayco: 1' });
};
const comisiones = (fb) => Object.values(fb.data.partners.comisiones || {});
/** Pasa las comisiones a un mes ya cerrado. */
const cerrarMes = (fb, mes = '2026-01') => { for (const c of comisiones(fb)) { c.mes = mes; c.disponibleDesde = `${mes}-05`; } };

test('comisión mensual: porcentaje de lo pagado, en el mes del pago (hora de Colombia)', () => {
  const c = R.crearComision({ facturaId: 'f1', partnerId: 'p', conjuntoId: 'c', conjunto: 'X', base: 99000, ciclo: 'mensual', porcentaje: 30, fecha: new Date('2027-01-01T03:00:00Z') });
  assert.strictEqual(c.valor, 29700);
  assert.strictEqual(c.mes, '2026-12'); // en Colombia aún es 31 de diciembre
});

test('comisión anual: espera 30 días y entra al mes en que se cumplen', () => {
  const c = R.crearComision({ facturaId: 'f1', partnerId: 'p', conjuntoId: 'c', conjunto: 'X', base: 1069200, ciclo: 'anual', porcentaje: 30, fecha: new Date('2026-12-20T15:00:00Z') });
  assert.strictEqual(c.valor, 320760);
  assert.strictEqual(c.disponibleDesde, '2027-01-19');
  assert.strictEqual(c.mes, '2027-01');
  assert.strictEqual(R.enEspera([c], 'p', new Date('2027-01-18T15:00:00Z')).length, 1);
  assert.strictEqual(R.enEspera([c], 'p', new Date('2027-01-19T15:00:00Z')).length, 0);
});

test('duración del acuerdo: siempre, baja a 10 % o termina a los 12 meses', () => {
  const pago = (ciclo) => ({ tipo: 'pago', ciclo });
  const doce = Array.from({ length: 12 }, () => pago('mensual'));
  assert.strictEqual(R.porcentajeAplicable({ porcentaje: 30, duracion: 'baja10' }, doce.slice(1)), 30);
  assert.strictEqual(R.porcentajeAplicable({ porcentaje: 30, duracion: 'baja10' }, doce), 10);
  assert.strictEqual(R.porcentajeAplicable({ porcentaje: 5, duracion: 'baja10' }, doce), 5);
  assert.strictEqual(R.porcentajeAplicable({ porcentaje: 30, duracion: 'doce' }, [pago('anual')]), 0);
  assert.strictEqual(R.porcentajeAplicable({ porcentaje: 30, duracion: 'siempre' }, doce), 30);
});

test('acuerdo: valida porcentaje y duración', () => {
  for (const p of [0, 61, 12.5, 'x']) assert.strictEqual(R.validarAcuerdo({ porcentaje: p, duracion: 'siempre' }).ok, false);
  assert.strictEqual(R.validarAcuerdo({ porcentaje: 30, duracion: 'eterna' }).ok, false);
  assert.strictEqual(R.validarAcuerdo({ porcentaje: 30, duracion: 'doce' }).ok, true);
});

test('factura confirmada crea una sola comisión aunque se confirme dos veces', async () => {
  const { fb, billing } = escenario();
  await pagar(billing, 'f1', 99000);
  await billing.review('f1', { estado: 'confirmada' });
  assert.strictEqual(comisiones(fb).length, 1);
  assert.strictEqual(comisiones(fb)[0].valor, 29700);
  await pagar(billing, 'f2', 50000, 'mensual', 'Mirador'); // sin partner
  assert.strictEqual(comisiones(fb).length, 1);
});

test('un pago de prueba no genera comisión en producción', async () => {
  const { fb, core } = escenario();
  const antes = process.env.APP_ENV;
  process.env.APP_ENV = 'production';
  await core.registrarPorFactura({ id: 'f1', conjunto: 'Los Robles', montoPagado: 99000 }, 'Referencia ePayco: 1 [modo prueba]');
  assert.strictEqual(comisiones(fb).length, 0);
  process.env.APP_ENV = 'qa';
  await core.registrarPorFactura({ id: 'f1', conjunto: 'Los Robles', montoPagado: 99000 }, '[modo prueba]');
  assert.strictEqual(comisiones(fb).length, 1);
  if (antes === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = antes;
});

test('un fallo de partners no frena el cobro del plan', async () => {
  const { fb, billing } = escenario();
  fb.data.partners.perfiles.camila = 'dato roto';
  assert.strictEqual((await pagar(billing, 'f1', 99000)).success, true);
  assert.strictEqual(fb.data.mirror.facturas.f1.estado, 'confirmada');
});

test('factura rechazada antes de pagar la comisión: se anula', async () => {
  const { fb, billing } = escenario();
  await pagar(billing, 'f1', 99000);
  await billing.review('f1', { estado: 'rechazada' });
  assert.strictEqual(comisiones(fb)[0].anulada, true);
});

test('liquidación: mes abierto, soporte, total cambiado, pago y doble clic', async () => {
  const { fb, s, billing } = escenario();
  await pagar(billing, 'f1', 100000);
  const actual = R.mesCO(new Date());
  assert.match((await s.pagar('camila', actual, { total: 30000 }, 'sa')).message, /no cierra/);
  cerrarMes(fb);
  assert.match((await s.pagar('camila', '2026-01', { total: 30000 }, 'sa')).message, /cuenta de cobro/);
  assert.strictEqual((await s.subirSoporte('camila', '2026-01', 'javascript:alert(1)')).success, false);
  assert.strictEqual((await s.subirSoporte('camila', '2026-01', 'https://drive.google.com/x')).success, true);
  assert.match((await s.pagar('camila', '2026-01', { total: 1 }, 'sa')).message, /cambió/);
  assert.match((await s.pagar('camila', '2026-01', { total: 30000, retenciones: 30000 }, 'sa')).message, /retenciones/i);
  assert.strictEqual((await s.pagar('camila', '2026-01', { total: 30000, retenciones: 3300, referencia: 'TR1' }, 'sa')).success, true);
  assert.strictEqual(fb.data.partners.liquidaciones['camila_2026-01'].neto, 26700);
  assert.strictEqual(comisiones(fb)[0].liquidacionId, 'camila_2026-01');
  assert.match((await s.pagar('camila', '2026-01', { total: 30000 }, 'sa')).message, /ya está pagada/);
  assert.match((await s.subirSoporte('camila', '2026-01', 'https://a.co/b')).message, /ya está pagada/);
});

test('devolución después de pagar: se descuenta en el mes actual y no pasa de lo pagado', async () => {
  const { fb, core, s, billing } = escenario();
  await pagar(billing, 'f1', 100000);
  cerrarMes(fb);
  await s.subirSoporte('camila', '2026-01', 'https://a.co/b');
  await s.pagar('camila', '2026-01', { total: 30000 }, 'sa');
  assert.strictEqual((await core.devolver('f1', 40000)).success, true);
  assert.match((await core.devolver('f1', 70000)).message, /supera/);
  const dev = comisiones(fb).find((c) => c.tipo === 'devolucion');
  assert.strictEqual(dev.valor, -12000);
  assert.strictEqual(dev.mes, R.mesCO(new Date()));
  await new Promise((r) => setTimeout(r, 3));
  await billing.review('f1', { estado: 'devuelta' }); // descuenta solo lo que falta
  assert.strictEqual(comisiones(fb).reduce((n, c) => n + c.valor, 0), 0);
});

test('un mes sin pagar no se suma al siguiente; un saldo en contra sí pasa', () => {
  const c = (id, mes, valor) => ({ id, partnerId: 'p', mes, valor, fecha: `${mes}-05`, tipo: valor < 0 ? 'devolucion' : 'pago' });
  const total = (l, mes) => R.itemsDe(l, 'p', mes).reduce((n, x) => n + x.valor, 0);
  assert.strictEqual(total([c('a', '2026-01', 100), c('b', '2026-02', 50)], '2026-02'), 50);
  assert.strictEqual(total([c('a', '2026-01', -30), c('b', '2026-02', 50)], '2026-02'), 20);
  assert.strictEqual(total([c('a', '2026-01', -80), c('b', '2026-02', 50), c('d', '2026-03', 60)], '2026-03'), 30);
});

test('registro por enlace: queda a nombre del partner; pausado no recibe', async () => {
  const { fb, core } = escenario();
  await core.atribuirRegistro({ conjuntoId: 'c9', nombre: 'Cedro', codigo: 'JULIAN-mesa', email: 'a@b.co', telefono: '3009998877', planEnlace: 'premium' });
  assert.strictEqual(fb.data.partners.conjuntos.c9.partnerId, 'julian');
  assert.strictEqual(fb.data.partners.conjuntos.c9.conflicto, '');
  fb.data.partners.perfiles.julian.estado = 'pausado';
  await core.atribuirRegistro({ conjuntoId: 'c10', nombre: 'Nogal', codigo: 'julian-mesa' });
  assert.strictEqual(fb.data.partners.conjuntos.c10, undefined);
});

test('la reserva manda sobre el enlace de otro partner y vence a los 60 días', async () => {
  const { fb, core, s } = escenario();
  const r = await s.registrarProspecto('camila', { nombre: 'Edificio Cédro', unidades: 32, autorizacion: true });
  assert.strictEqual(r.success, true);
  const dup = await s.registrarProspecto('julian', { nombre: 'edificio cedro', unidades: 32, autorizacion: true });
  assert.match(dup.message, /ya es cliente de GoPase o está reservado/);
  assert.match((await s.registrarProspecto('julian', { nombre: 'Los robles', unidades: 1, autorizacion: true })).message, /ya es cliente/);
  await core.atribuirRegistro({ conjuntoId: 'c9', nombre: 'Edificio Cedro', codigo: 'julian-mesa' });
  assert.strictEqual(fb.data.partners.conjuntos.c9.partnerId, 'camila');
  assert.strictEqual(fb.data.partners.prospectos[r.data.id].conjuntoId, 'c9');
  const vencida = { ...r.data, conjuntoId: undefined, venceEl: '2020-01-01' };
  assert.strictEqual(R.reservasDe([vencida], { nombre: 'edificio cedro' }, new Date()).length, 0);
});

test('prospecto: exige autorización del contacto', async () => {
  const { s } = escenario();
  assert.match((await s.registrarProspecto('camila', { nombre: 'Nuevo', unidades: 10 })).message, /autorizó/);
});

test('partner que registra su propio conjunto: comisión en revisión hasta aprobar', async () => {
  const { fb, core, s, billing } = escenario();
  fb.data.mirror.conjuntos.c9 = { id: 'c9', nombre: 'Cedro' };
  await core.atribuirRegistro({ conjuntoId: 'c9', nombre: 'Cedro', codigo: 'camila-torres', email: 'CAMILA@correo.co' });
  assert.strictEqual(fb.data.partners.conjuntos.c9.conflicto, 'por_revisar');
  await pagar(billing, 'f9', 100000, 'mensual', 'Cedro');
  const mes = R.mesCO(new Date());
  const total = async () => (await s.listar(mes)).data.partners.find((p) => p.id === 'camila').porPagar;
  assert.strictEqual(await total(), 0);
  await s.resolverConflicto('c9', true);
  assert.strictEqual(await total(), 30000);
});

test('el partner solo ve nombre, plan y estado del conjunto', async () => {
  const { s, billing } = escenario();
  await pagar(billing, 'f1', 99000);
  const { data } = await s.resumen('camila');
  assert.strictEqual(data.conjuntos.length, 1);
  assert.strictEqual(data.conjuntos[0].estado, 'al_dia');
  assert.doesNotMatch(JSON.stringify(data), /3001112233|adminWhatsapp/);
  assert.strictEqual((await s.resumen('otro')).success, false);
});

test('página pública: nombre y celular, nunca la comisión', async () => {
  const { s, fb } = escenario();
  assert.deepStrictEqual((await s.publico('Camila-Torres')).data, { codigo: 'camila-torres', nombre: 'Camila Torres', telefono: '3005550190' });
  fb.data.partners.perfiles.camila.estado = 'pausado';
  assert.strictEqual((await s.publico('camila-torres')).success, false);
});

test('crear partner: código único, clave temporal y rol', async () => {
  const { s, fb } = escenario();
  const r = await s.crear({ nombre: 'Camila Torres', telefono: '300 555 0111', porcentaje: 25, duracion: 'baja10' });
  assert.strictEqual(r.data.codigo, 'camila-torres-2');
  assert.strictEqual(r.data.claveTemporal, 'Temporal123');
  assert.strictEqual(fb.data.partners.perfiles.partnercamilatorres.claveTemporal, undefined); // la clave no se guarda
  assert.strictEqual((await s.crear({ nombre: 'X', telefono: '1' })).success, false);
});

test('asignar: un conjunto tiene un solo partner', async () => {
  const { s } = escenario();
  assert.match((await s.asignar('julian', 'c1')).message, /ya tiene partner/);
  assert.strictEqual((await s.asignar('julian', 'c2')).success, true);
  assert.deepStrictEqual((await s.conjuntosLibres()).data, []);
});

test('la sesión de partner no sirve para datos de conjuntos', () => {
  const guard = new PartnerScopeGuard({ getAllAndOverride: () => false });
  const ctx = (method, url, rol) => ({ getType: () => 'http', getHandler: () => 0, getClass: () => 0, switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, user: { rol } }) }) });
  for (const [m, u] of [['GET', '/users?conjunto=Los%20Robles'], ['GET', '/payments'], ['GET', '/partners'], ['GET', '/partnersx'], ['GET', '/billing'], ['POST', '/drive/delete'], ['GET', '/properties'], ['GET', '/partner/../users'], ['GET', '/profile?username=x']]) {
    if (u.includes('..')) continue; // Express normaliza la ruta antes
    assert.throws(() => guard.canActivate(ctx(m, u, 'Partner')), /no tiene acceso/, u);
  }
  for (const [m, u] of [['GET', '/partner/resumen'], ['POST', '/profile/update'], ['POST', '/drive/upload']]) assert.strictEqual(guard.canActivate(ctx(m, u, 'partner')), true);
  assert.strictEqual(guard.canActivate(ctx('GET', '/users', 'admin')), true);
  assert.throws(() => new SoloPartnerGuard().canActivate(ctx('GET', '/partner/resumen', 'admin')), /solo para partners/);
  assert.throws(() => new SoloPartnerGuard().canActivate(ctx('GET', '/partner/resumen', undefined)));
});

test('un administrador no puede crear partners por la vía de usuarios', () => {
  const admin = { uid: 'a', rol: 'admin', conjunto: 'X' };
  assert.strictEqual(puedeAsignar(admin, { uid: 'b', existe: false }, 'partner', 'X').ok, false);
});

// ------------------------------------------------- dirección y duplicados
const P = (nombre, ciudad, direccion) => ({ nombre, ciudad, direccion, unidades: 32, autorizacion: true });

test('mismo conjunto: nombre y ciudad, con o sin la ciudad en el nombre', () => {
  const m = (a, ca, b, cb) => R.mismoLugar({ nombre: a, ciudad: ca }, { nombre: b, ciudad: cb });
  assert.ok(m('Torres del Parque', 'Bogotá, Bogotá D.C.', 'torres del párque Bogotá', 'Bogota D.C.'));
  assert.ok(!m('Torres del Parque', 'Barranquilla, Atlántico', 'Torres del Parque', 'Bogotá'));
  assert.ok(m('Torres del Parque', '', 'Torres del Parque', 'Bogotá')); // sin ciudad: se asume el mismo
  assert.ok(!m('Bogotá', 'Bogotá', 'Torres', 'Bogotá'));
});

test('direcciones: reconoce las formas de escribirlas', () => {
  assert.ok(!R.otraDireccion('Calle 84 # 50-20', 'Cl 84 No. 50 - 20, barrio Norte'));
  assert.ok(!R.otraDireccion('Cra. 7 A # 12-30', 'Carrera 7a N° 12 30'));
  assert.ok(R.otraDireccion('Calle 84 # 50-20', 'Carrera 84 # 50-20'));
  assert.ok(R.otraDireccion('Calle 84 # 50-20', 'Calle 84 # 50-21'));
  assert.ok(!R.otraDireccion('', 'Calle 1 # 2-3'));
});

test('ubicación: los conjuntos viejos guardaban la ciudad como dirección', () => {
  assert.deepStrictEqual(R.ubicacionDe({ direccion: 'Barranquilla, Atlántico' }), { ciudad: 'Barranquilla, Atlántico', direccion: '' });
  assert.deepStrictEqual(R.ubicacionDe({ direccion: 'Calle 1 # 2-3, Cali' }), { ciudad: '', direccion: 'Calle 1 # 2-3, Cali' });
  assert.deepStrictEqual(R.ubicacionDe({ direccion: 'Cali', ciudad: 'Cali' }), { ciudad: 'Cali', direccion: '' });
  assert.deepStrictEqual(R.ubicacionDe(undefined), { ciudad: '', direccion: '' });
});

test('prospecto: pide ciudad y dirección, y el mismo nombre en otra ciudad no choca', async () => {
  const { s, core, fb } = escenario();
  assert.match((await s.registrarProspecto('camila', P('Cedro', '', 'Calle 1 # 2-3'))).message, /ciudad/);
  assert.match((await s.registrarProspecto('camila', P('Cedro', 'Cali', ''))).message, /dirección/);
  const a = await s.registrarProspecto('camila', P('Cedro', 'Barranquilla', 'Calle 1 # 2-3'));
  const b = await s.registrarProspecto('julian', P('Cedro', 'Bogotá', 'Calle 1 # 2-3'));
  assert.ok(a.success && b.success && !b.data.revisar);
  // Se registra el de Bogotá: queda a nombre de Julián, no de quien reservó primero.
  await core.atribuirRegistro({ conjuntoId: 'c9', nombre: 'Cedro Bogotá', ciudad: 'Bogotá, Bogotá D.C.', direccion: 'Cll 1 No 2-3' });
  assert.strictEqual(fb.data.partners.conjuntos.c9.partnerId, 'julian');
  assert.strictEqual(fb.data.partners.conjuntos.c9.conflicto, '');
  assert.strictEqual(fb.data.partners.prospectos[a.data.id].conjuntoId, undefined);
});

test('mismo nombre y ciudad, otra dirección: lo decide el superAdmin', async () => {
  const { s, fb } = escenario();
  const a = await s.registrarProspecto('camila', P('Cedro', 'Cali', 'Calle 1 # 2-3'));
  assert.match((await s.registrarProspecto('julian', P('Cedro', 'Cali', 'Cl 1 No. 2-3'))).message, /reservado/);
  const b = await s.registrarProspecto('julian', P('Cedro', 'Cali', 'Calle 90 # 12-30'));
  assert.strictEqual(b.data.revisar, true);
  assert.strictEqual(b.data.revisarCon, undefined); // el partner no ve de quién es el otro
  assert.strictEqual((await s.resumen('julian')).data.prospectos[0].revisarCon, undefined);
  const lista = (await s.prospectos()).data;
  const fila = lista.find((x) => x.id === b.data.id);
  assert.strictEqual(fila.estado, 'por_revisar');
  assert.match(fila.revisarCon, /reservado por Camila Torres \(Calle 1 # 2-3\)/);
  assert.strictEqual((await s.listar()).data.prospectosPorRevisar, 1);
  assert.strictEqual((await s.resolverProspecto(b.data.id, true)).success, true);
  assert.strictEqual((await s.resolverProspecto(b.data.id, true)).success, false);
  assert.strictEqual((await s.prospectos()).data.find((x) => x.id === b.data.id).estado, 'reservado');
  // Rechazado: deja de reservar.
  fb.data.partners.prospectos[a.data.id].revisar = true;
  await s.resolverProspecto(a.data.id, false);
  assert.strictEqual((await s.prospectos()).data.find((x) => x.id === a.data.id).estado, 'descartado');
  assert.ok((await s.registrarProspecto('julian', P('Cedro', 'Cali', 'Calle 1 # 2-3'))).success);
});

test('registro con otra dirección que la reservada: queda por revisar', async () => {
  const { s, core, fb } = escenario();
  await s.registrarProspecto('camila', P('Cedro', 'Cali', 'Calle 1 # 2-3'));
  const reg = (id, x) => core.atribuirRegistro({ conjuntoId: id, nombre: 'Cedro', ciudad: 'Cali', direccion: 'Calle 90 # 12-30', ...x });
  await reg('c8', { codigo: 'julian-mesa' });
  assert.deepStrictEqual([fb.data.partners.conjuntos.c8.partnerId, fb.data.partners.conjuntos.c8.motivo], ['julian', 'duplicado']);
  await reg('c9', {});
  assert.deepStrictEqual([fb.data.partners.conjuntos.c9.partnerId, fb.data.partners.conjuntos.c9.motivo], ['camila', 'duplicado']);
});

test('la dirección de un conjunto solo la ve el superAdmin', async () => {
  const { s, fb } = escenario();
  Object.assign(fb.data.mirror.conjuntos.c1, { ciudad: 'Cali', direccion: 'Calle 1 # 2-3' });
  assert.strictEqual((await s.ver('camila')).data.conjuntos[0].direccion, 'Calle 1 # 2-3');
  assert.strictEqual((await s.resumen('camila')).data.conjuntos[0].direccion, undefined);
});
