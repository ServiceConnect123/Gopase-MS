// Recuperar el acceso con código por WhatsApp.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const R = require(path.join(__dirname, '../dist/recuperar/recuperar.rules.js'));
const { RecuperarService } = require(path.join(__dirname, '../dist/recuperar/recuperar.service.js'));

test('código de 6 dígitos, se guarda solo el hash y se verifica', () => {
  const c = R.generarCodigo();
  assert.match(c, /^\d{6}$/);
  const prev = { hash: R.hashCodigo(c, 'ana', 's'), expira: 1000, intentos: 0, envios: [] };
  assert.notStrictEqual(prev.hash, c);
  assert.strictEqual(R.verificar(prev, c, 'ana', 's', 500), 'ok');
  assert.strictEqual(R.verificar(prev, c, 'otro', 's', 500), 'incorrecto', 'el hash va atado a la cuenta');
  assert.strictEqual(R.verificar(prev, c, 'ana', 's', 1001), 'vencido');
  assert.strictEqual(R.verificar({ ...prev, intentos: 5 }, c, 'ana', 's', 500), 'bloqueado');
  assert.strictEqual(R.verificar(null, c, 'ana', 's', 500), 'sin_codigo');
});

test('tope de 3 envíos por hora', () => {
  const ahora = 10 * 3600000;
  assert.strictEqual(R.puedeEnviar({ envios: [ahora - 1000, ahora - 2000] }, ahora).ok, true);
  assert.strictEqual(R.puedeEnviar({ envios: [ahora - 1000, ahora - 2000, ahora - 3000] }, ahora).ok, false);
  assert.strictEqual(R.puedeEnviar({ envios: [ahora - 4000000, ahora - 5000000, ahora - 6000000] }, ahora).ok, true, 'los de hace más de una hora no cuentan');
});

function montar(usuarios, { disabled = false } = {}) {
  const data = { mirror: { usuarios, recuperaciones: {} } };
  const ref = (p) => {
    const k = p.split('/').pop();
    return {
      get: async () => ({ val: () => data.mirror.recuperaciones[k] || null }),
      set: async (v) => { data.mirror.recuperaciones[k] = v; },
      update: async (v) => { data.mirror.recuperaciones[k] = { ...(data.mirror.recuperaciones[k] || {}), ...v }; },
    };
  };
  const fb = {
    isEnabled: () => true,
    liveVal: async () => data.mirror.usuarios,
    db: () => ({ ref }),
    auth: () => ({ getUser: async (u) => { if (!usuarios[u]) throw new Error('no user record'); return { uid: u, disabled }; } }),
  };
  const enviados = [];
  const wsp = { sendMessage: async (tel, texto, conjunto, canal) => { enviados.push({ tel, texto, conjunto, canal }); return true; } };
  const claves = [];
  const login = { setPassword: async (u, p) => { claves.push({ u, p }); return { success: true }; } };
  const svc = new RecuperarService(fb, wsp, login, { get: (k, d) => d });
  return { svc, data, enviados, claves };
}

const ana = { usuario: 'ana', nombre: 'Ana Ruiz', phone: '3001112233', conjunto: 'Los Pinos', documentNumber: '1234567', loginCon: 'documento', estado: 'activo' };

test('pide y confirma por usuario; la contraseña cambia y el código no se reutiliza', async () => {
  const { svc, data, enviados, claves } = montar({ ana });
  const r = await svc.solicitar('ana');
  assert.strictEqual(r.success, true);
  assert.strictEqual(enviados.length, 1);
  assert.strictEqual(enviados[0].conjunto, 'Los Pinos');
  assert.strictEqual(enviados[0].canal, 'gopase', 'sale por el número global de GoPase');
  const codigo = enviados[0].texto.match(/\*(\d{6})\*/)[1];
  assert.ok(!JSON.stringify(data.mirror.recuperaciones).includes(codigo), 'no se guarda el código en claro');
  const mal = await svc.confirmar('ana', '000000' === codigo ? '111111' : '000000', 'Nueva#Clave1');
  assert.strictEqual(mal.success, false);
  assert.strictEqual(data.mirror.recuperaciones.ana.intentos, 1);
  const bien = await svc.confirmar('ana', codigo, 'Nueva#Clave1');
  assert.strictEqual(bien.success, true);
  assert.deepStrictEqual(claves, [{ u: 'ana', p: 'Nueva#Clave1' }]);
  const otra = await svc.confirmar('ana', codigo, 'Otra#Clave22');
  assert.strictEqual(otra.success, false, 'el código ya no sirve');
});

test('misma respuesta si la cuenta no existe, y no envía nada', async () => {
  const { svc, enviados } = montar({ ana });
  const a = await svc.solicitar('nadie');
  const b = await svc.solicitar('ana');
  assert.strictEqual(a.message, b.message);
  assert.strictEqual(enviados.length, 1);
});

test('no envía a cuentas deshabilitadas ni a teléfonos de ceros; exige contraseña segura', async () => {
  const d = montar({ ana }, { disabled: true });
  await d.svc.solicitar('ana');
  assert.strictEqual(d.enviados.length, 0);
  const z = montar({ ana: { ...ana, phone: '0000000000' } });
  await z.svc.solicitar('ana');
  assert.strictEqual(z.enviados.length, 0);
  const s = montar({ ana });
  assert.strictEqual((await s.svc.confirmar('ana', '123456', 'corta')).success, false);
});
