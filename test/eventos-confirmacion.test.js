// Eventos: confirmación previa (RSVP) antes de que el evento empiece.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventsService } = require(path.join(__dirname, '../dist/events/events.service.js'));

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
    child: (k) => ref(`${p}/${k}`),
  });
  return { data, isEnabled: () => true, db: () => ({ ref }) };
}

const manana = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const ayer = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const base = () => ({
  mirror: {
    eventos: {
      e1: { id: 'e1', titulo: 'Asamblea', fecha: manana, hora: '19:00', audiencia: 'todos' },
      e2: { id: 'e2', titulo: 'Pasado', fecha: ayer, hora: '10:00', audiencia: 'todos' },
      e3: { id: 'e3', titulo: 'Junta', fecha: manana, hora: '19:00', audiencia: 'seleccion', invitados: ['ana'] },
    },
  },
});

test('confirma antes del evento y puede cambiar la respuesta', async () => {
  const fb = fakeFirebase(base());
  const svc = new EventsService(fb, {});
  assert.strictEqual((await svc.confirmar('e1', { usuario: 'pepe', nombre: 'Pepe', respuesta: 'si' })).success, true);
  assert.strictEqual(fb.data.mirror.eventos.e1.confirmaciones.pepe.respuesta, 'si');
  await svc.confirmar('e1', { usuario: 'pepe', respuesta: 'no' });
  assert.strictEqual(fb.data.mirror.eventos.e1.confirmaciones.pepe.respuesta, 'no');
});

test('no confirma si ya empezó, si no está invitado o con respuesta inválida', async () => {
  const svc = new EventsService(fakeFirebase(base()), {});
  assert.match((await svc.confirmar('e2', { usuario: 'pepe', respuesta: 'si' })).message, /ya empezó/);
  assert.match((await svc.confirmar('e3', { usuario: 'pepe', respuesta: 'si' })).message, /no está dirigido/);
  assert.strictEqual((await svc.confirmar('e3', { usuario: 'ana', respuesta: 'tal_vez' })).success, true);
  assert.match((await svc.confirmar('e1', { usuario: 'pepe', respuesta: 'quizas' })).message, /sí, no o tal vez/);
});

test('editar el evento no borra las confirmaciones', async () => {
  const fb = fakeFirebase(base());
  const svc = new EventsService(fb, {});
  await svc.confirmar('e1', { usuario: 'pepe', respuesta: 'si' });
  const r = await svc.update('e1', { titulo: 'Asamblea general', fecha: manana, hora: '19:00' });
  assert.strictEqual(r.success, true);
  assert.strictEqual(fb.data.mirror.eventos.e1.confirmaciones.pepe.respuesta, 'si');
});
