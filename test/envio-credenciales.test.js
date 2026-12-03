// Envío masivo de usuario y clave: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'users/envio-credenciales.rules.js'));

const usuarios = [
  { usuario: 'ana', nombre: 'Ana', rol: 'propietario', phone: '3001234567' },
  { usuario: 'luis', nombre: 'Luis', rol: 'propietario', phone: '' },
  { usuario: 'eva', nombre: 'Eva', rol: 'inquilino', phone: '3009998877' },
  { usuario: 'vigi', nombre: 'Carlos', rol: 'vigilante', phone: '3105556677' },
  { usuario: 'adm', nombre: 'Admin', rol: 'admin', phone: '3111111111' },
  { usuario: 'root', nombre: 'Root', rol: 'superAdmin', phone: '3111111112' },
];

test('todos: residentes y vigilantes con teléfono; nunca administradores', () => {
  const r = R.destinatariosEnvio(usuarios, { alcance: 'todos', conSesion: new Set(['ana']) });
  assert.deepStrictEqual(r.destinatarios.map((d) => d.usuario), ['ana', 'eva', 'vigi']);
  assert.deepStrictEqual(r.sinTelefono.map((d) => d.usuario), ['luis']);
});

test('sin-sesion: solo quienes nunca han entrado', () => {
  const r = R.destinatariosEnvio(usuarios, { alcance: 'sin-sesion', conSesion: new Set(['ana', 'vigi']) });
  assert.deepStrictEqual(r.destinatarios.map((d) => d.usuario), ['eva']);
});

test('no se incluye a quien envía', () => {
  const r = R.destinatariosEnvio(usuarios, { alcance: 'todos', conSesion: new Set(), actor: 'VIGI' });
  assert.ok(!r.destinatarios.some((d) => d.usuario === 'vigi'));
});

test('un envío en curso bloquea otro hasta 3 horas', () => {
  const ahora = Date.parse('2026-12-03T15:00:00Z');
  assert.ok(R.envioEnCurso({ estado: 'enviando', inicio: '2026-12-03T14:00:00Z' }, ahora));
  assert.ok(!R.envioEnCurso({ estado: 'enviando', inicio: '2026-12-03T10:00:00Z' }, ahora));
  assert.ok(!R.envioEnCurso({ estado: 'terminado', inicio: '2026-12-03T14:50:00Z' }, ahora));
});

test('link informativo: opcional, agrega https y rechaza lo inválido', () => {
  assert.deepStrictEqual(R.linkInformativo(''), { ok: true, link: '' });
  assert.strictEqual(R.linkInformativo('gopase.co/ayuda').link, 'https://gopase.co/ayuda');
  assert.strictEqual(R.linkInformativo('https://youtu.be/abc').ok, true);
  assert.strictEqual(R.linkInformativo('no es link').ok, false);
  assert.strictEqual(R.linkInformativo('javascript:alert(1)').ok, false);
});

test('varios links: con título opcional, ignora vacíos, máximo 5', () => {
  const r = R.linksInformativos([{ titulo: 'Video', url: 'youtu.be/x' }, { url: '' }, 'gopase.co/guia']);
  assert.ok(r.ok);
  assert.deepStrictEqual(r.links, [{ titulo: 'Video', url: 'https://youtu.be/x' }, { titulo: '', url: 'https://gopase.co/guia' }]);
  assert.strictEqual(R.linksInformativos([{ url: 'a.co' }, { url: 'mal link' }]).message, 'El link 2 no es válido.');
  assert.strictEqual(R.linksInformativos(Array.from({ length: 6 }, () => 'a.co')).ok, false);
  assert.ok(R.textoLinks(r.links).includes('• Video: https://youtu.be/x'));
  assert.strictEqual(R.textoLinks([]), '');
});
