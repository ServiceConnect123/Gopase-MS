// Accesos cuando el residente escribe primero: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'users/accesos.rules.js'));

test('reconoce el pedido de accesos (enlace del kit y frases comunes)', () => {
  assert.ok(R.pideAccesos('Hola GoPase, quiero mis accesos'));
  assert.ok(R.pideAccesos('olvidé mi contraseña'));
  assert.ok(R.pideAccesos('No puedo entrar a la app'));
  assert.ok(R.pideAccesos('quiero activar mi cuenta'));
  assert.ok(!R.pideAccesos('¿cuánto debo de administración?'));
  assert.ok(!R.pideAccesos(''));
});

test('cuentas por teléfono: varias unidades, nunca superAdmin ni eliminados', () => {
  const usuarios = [
    { usuario: 'ana', nombre: 'Ana', rol: 'propietario', phone: '+57 300 123 4567', conjunto: 'Robles', parcela: 'Casa 1' },
    { usuario: 'ana2', nombre: 'Ana', rol: 'propietario', phone: '3001234567', conjunto: 'Pinos', parcela: 'Apto 2' },
    { usuario: 'root', rol: 'superAdmin', phone: '3001234567' },
    { usuario: 'vieja', rol: 'propietario', phone: '3001234567', eliminado: true },
    { usuario: 'luis', rol: 'propietario', phone: '3119998877' },
  ];
  assert.deepStrictEqual(R.cuentasPorTelefono(usuarios, '573001234567').map((c) => c.usuario), ['ana', 'ana2']);
  assert.deepStrictEqual(R.cuentasPorTelefono(usuarios, '123'), []);
});

test('mensaje: una sección por unidad con su enlace y los links informativos', () => {
  const m = R.mensajeAccesos('Ana María', [
    { cuenta: { usuario: 'ana', conjunto: 'Robles', unidad: 'Casa 1' }, acceso: { etiqueta: 'Cédula', valor: '123' }, enlace: 'https://x/activar?t=1', links: [{ titulo: 'Video', url: 'https://v' }] },
    { cuenta: { usuario: 'ana2', conjunto: 'Pinos', unidad: 'Apto 2' }, acceso: { etiqueta: 'Usuario', valor: 'ana2' }, enlace: 'https://x/activar?t=2', links: [] },
  ]);
  assert.ok(m.startsWith('¡Hola Ana!'));
  assert.ok(m.includes('*Robles · Casa 1*') && m.includes('*Pinos · Apto 2*'));
  assert.ok(m.includes('https://x/activar?t=1') && m.includes('https://x/activar?t=2'));
  assert.ok(m.includes('Más información (Video):* https://v'));
  assert.ok(!m.includes('Contraseña temporal'));
});

test('clave nueva: 8+ caracteres con letras y números', () => {
  assert.ok(R.problemaClave('corta1'));
  assert.ok(R.problemaClave('soloLetras'));
  assert.strictEqual(R.problemaClave('Robles2026'), '');
});

test('token: usado, vencido o inválido', () => {
  const ahora = 1_000_000;
  assert.strictEqual(R.estadoToken({ usuario: 'a', vence: ahora + 1 }, ahora), 'ok');
  assert.strictEqual(R.estadoToken({ usuario: 'a', vence: ahora + 1, usado: true }, ahora), 'usado');
  assert.strictEqual(R.estadoToken({ usuario: 'a', vence: ahora - 1 }, ahora), 'vencido');
  assert.strictEqual(R.estadoToken(null, ahora), 'invalido');
});

test('enlace wa.me con el pedido escrito y mensaje para el grupo', () => {
  const e = R.enlacePedido('+57 300 111 2233');
  assert.strictEqual(e, 'https://wa.me/573001112233?text=Hola%20GoPase%2C%20quiero%20mis%20accesos');
  assert.strictEqual(R.enlacePedido(''), '');
  assert.ok(R.mensajeGrupo('Los Robles', e).includes(e));
});
