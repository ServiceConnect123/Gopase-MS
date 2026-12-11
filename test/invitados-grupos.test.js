// Grupos de invitados: un QR por persona, envío por WhatsApp y resumen en portería.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { GuestsService } = require(path.join(__dirname, '../dist/guests/guests.service.js'));

function fakeFirebase(inicial) {
  const data = JSON.parse(JSON.stringify(inicial));
  const partes = (p) => p.split('/').filter(Boolean);
  const leer = (p) => partes(p).reduce((o, k) => (o == null ? undefined : o[k]), data);
  const escribir = (p, v) => {
    const ks = partes(p);
    let o = data;
    ks.slice(0, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; });
    o[ks[ks.length - 1]] = JSON.parse(JSON.stringify(v));
  };
  const ref = (p) => ({
    get: async () => { const v = leer(p); return { exists: () => v !== undefined && v !== null, val: () => v }; },
    set: async (v) => escribir(p, v),
    update: async (v) => { const prev = leer(p) || {}; escribir(p, { ...prev, ...v }); },
  });
  return { data, isEnabled: () => true, db: () => ({ ref }), liveVal: async (p) => leer(p) ?? null, liveValues: async (p) => Object.values(leer(p) || {}) };
}
const config = { get: (k, d) => (k === 'FRONTEND_URL' ? 'https://app.test' : d) };
const hoy = new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10);
const base = () => ({ mirror: { usuarios: { ana: { usuario: 'ana', nombre: 'Ana Ruiz', conjunto: 'Los Pinos', parcela: 'Casa 4' } } } });

test('crea el grupo con un QR distinto por persona', async () => {
  const fb = fakeFirebase(base());
  const svc = new GuestsService(fb, config);
  const r = await svc.crearGrupo({ propietario: 'ana', nombre: 'Cumpleaños de Sofía', fecha: hoy, invitados: [{ nombre: 'Luis', telefono: '300 111 2222' }, { nombre: 'Marta' }, { nombre: '  ' }] });
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.ids.length, 2);
  const invs = Object.values(fb.data.mirror.invitados);
  assert.strictEqual(new Set(invs.map((g) => g.qr.codigo)).size, 2);
  assert.ok(invs.every((g) => g.grupoNombre === 'Cumpleaños de Sofía' && g.conjunto === 'Los Pinos' && g.parcela === 'Casa 4'));
  assert.strictEqual(invs.find((g) => g.nombre === 'Luis').telefono, '3001112222');
});

test('valida nombre, fecha, invitados y máximo', async () => {
  const svc = new GuestsService(fakeFirebase(base()), config);
  assert.match((await svc.crearGrupo({ propietario: 'ana', nombre: '', fecha: hoy, invitados: [{ nombre: 'x' }] })).message, /nombre al grupo/);
  assert.match((await svc.crearGrupo({ propietario: 'ana', nombre: 'G', fecha: 'mañana', invitados: [{ nombre: 'x' }] })).message, /fecha/);
  assert.match((await svc.crearGrupo({ propietario: 'ana', nombre: 'G', fecha: hoy, invitados: [] })).message, /al menos un invitado/);
  const muchos = Array.from({ length: 61 }, (_, i) => ({ nombre: `P${i}` }));
  assert.match((await svc.crearGrupo({ propietario: 'ana', nombre: 'G', fecha: hoy, invitados: muchos })).message, /Máximo 60/);
});

test('portería ve el grupo y cuántos han llegado', async () => {
  const fb = fakeFirebase(base());
  const svc = new GuestsService(fb, config);
  const r = await svc.crearGrupo({ propietario: 'ana', nombre: 'Asado', fecha: hoy, invitados: [{ nombre: 'A' }, { nombre: 'B' }, { nombre: 'C' }] });
  const primero = fb.data.mirror.invitados[r.ids[0]];
  await svc.registrarIngresoQr(primero, 'vig1');
  const vista = await svc.paraPorteria(fb.data.mirror.invitados[r.ids[1]]);
  assert.deepStrictEqual(vista.grupo, { id: r.grupoId, nombre: 'Asado', total: 3, llegaron: 1 });
});

test('envía el pase solo a quienes tienen teléfono y lo marca enviado', async () => {
  const fb = fakeFirebase(base());
  const svc = new GuestsService(fb, config);
  const r = await svc.crearGrupo({ propietario: 'ana', nombre: 'Asado', fecha: hoy, invitados: [{ nombre: 'A', telefono: '3001112222' }, { nombre: 'B' }] });
  const enviados = [];
  const res = await svc.enviarGrupo(r.grupoId, async (tel, texto, conjunto) => { enviados.push({ tel, conjunto, ok: texto.includes('https://app.test/invitado?c=') }); return true; }, { pausaMs: 0, esperar: true });
  assert.strictEqual(res.enCola, 1);
  assert.deepStrictEqual(enviados, [{ tel: '3001112222', conjunto: 'Los Pinos', ok: true }]);
  assert.strictEqual(fb.data.mirror.invitados[r.ids[0]].enviadoWsp, true);
  assert.match((await svc.enviarGrupo(r.grupoId, async () => true, { pausaMs: 0 })).message, /pendientes de envío/);
});

test('visitante sin QR: queda adentro, sin pase y con quién lo registró', async () => {
  const fb = fakeFirebase(base());
  const svc = new GuestsService(fb, config);
  const r = await svc.create({ id: 'w1', nombre: 'Pedro', fecha: hoy, propietario: 'ana', ingresoSinQr: true, horaIngreso: '9:40 a. m.', ingresoPor: 'vig1', estado: 'Pendiente' });
  assert.strictEqual(r.success, true);
  const g = fb.data.mirror.invitados.w1;
  assert.strictEqual(g.estado, 'Ingresó');
  assert.strictEqual(g.horaIngreso, '9:40 a. m.');
  assert.strictEqual(g.sinQr, true);
  assert.strictEqual(g.ingresoPor, 'vig1');
  assert.ok(!g.qr, 'sin QR');
  assert.strictEqual(g.conjunto, 'Los Pinos');
});
