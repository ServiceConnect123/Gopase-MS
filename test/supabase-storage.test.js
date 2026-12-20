// Imágenes y comprobantes en Supabase Storage (reemplaza la subida a Drive vía Apps Script).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const s = require(path.join(dist, 'drive/supabase-storage.js'));
const { DriveService } = require(path.join(dist, 'drive/drive.service.js'));

const CFG = { url: 'https://proyecto.supabase.co', key: 'clave-de-prueba', bucket: 'gopase-archivos' };
const envDe = (obj) => ({ get: (k, d) => (obj[k] !== undefined ? obj[k] : d) });
const resp = (status, body = '{}') => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('configDesdeEnv: exige URL y service role key; bucket por defecto', () => {
  assert.strictEqual(s.configDesdeEnv(() => undefined), null);
  assert.strictEqual(s.configDesdeEnv((k) => ({ SUPABASE_URL: 'https://x.supabase.co' })[k]), null);
  const c = s.configDesdeEnv((k) => ({ SUPABASE_URL: 'https://x.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'k' })[k]);
  assert.deepStrictEqual(c, { url: 'https://x.supabase.co', key: 'k', bucket: 'gopase-archivos' });
});

test('rutaObjeto: carpeta saneada, año/mes, uuid y extensión; nunca un segmento "d"', () => {
  const r = s.rutaObjeto('Comprobante Marzo.JPG', 'image/jpeg', 'Avisos - Conjunto Álamos', new Date(2026, 2, 5), 'u1');
  assert.strictEqual(r, 'avisos-conjunto-alamos/2026/03/u1_comprobante-marzo.jpg');
  assert.strictEqual(s.rutaObjeto('x', 'application/pdf', 'd', new Date(2026, 0, 1), 'u2'), 'general/2026/01/u2_archivo.pdf');
  assert.ok(!/\/d\//.test(s.urlPublica(CFG, r)));
});

test('urlPublica y rutaDesdeUrl son inversas; URLs de Drive no se reconocen', () => {
  const ruta = 'soporte/2026/12/u3_foto.png';
  const url = s.urlPublica(CFG, ruta);
  assert.strictEqual(url, 'https://proyecto.supabase.co/storage/v1/object/public/gopase-archivos/soporte/2026/12/u3_foto.png');
  assert.strictEqual(s.rutaDesdeUrl(CFG, url), ruta);
  assert.strictEqual(s.rutaDesdeUrl(CFG, 'https://drive.google.com/uc?id=abc'), null);
  assert.strictEqual(s.rutaDesdeUrl(CFG, 'https://otro.supabase.co/storage/v1/object/public/gopase-archivos/a.png'), null);
});

test('subir: si el bucket no existe lo crea y reintenta una vez', async () => {
  const llamadas = [];
  let subidas = 0;
  const fetchFn = async (url, init) => {
    llamadas.push(`${init.method} ${url.replace(CFG.url, '')}`);
    assert.strictEqual(init.headers.Authorization, `Bearer ${CFG.key}`);
    if (url.endsWith('/storage/v1/bucket')) {
      const b = JSON.parse(init.body);
      assert.strictEqual(b.public, true);
      return resp(200);
    }
    subidas += 1;
    return subidas === 1 ? resp(400, '{"error":"Bucket not found"}') : resp(200);
  };
  const url = await s.subir(CFG, fetchFn, Buffer.from('hola'), 'a/2026/12/u_x.jpg', 'image/jpeg');
  assert.strictEqual(url, s.urlPublica(CFG, 'a/2026/12/u_x.jpg'));
  assert.deepStrictEqual(llamadas, [
    'POST /storage/v1/object/gopase-archivos/a/2026/12/u_x.jpg',
    'POST /storage/v1/bucket',
    'POST /storage/v1/object/gopase-archivos/a/2026/12/u_x.jpg',
  ]);
});

test('subir: otro error no crea bucket y lanza', async () => {
  const fetchFn = async () => resp(403, '{"error":"Unauthorized"}');
  await assert.rejects(() => s.subir(CFG, fetchFn, Buffer.from('x'), 'a.jpg', 'image/jpeg'), /HTTP 403/);
});

test('DriveService: con Supabase configurado sube ahí y devuelve la URL pública', async () => {
  const svc = new DriveService(envDe({ SUPABASE_URL: CFG.url, SUPABASE_SERVICE_ROLE_KEY: CFG.key, SCRIPT_URL: 'https://script.google.com/x' }));
  const pedidas = [];
  svc.fetchFn = async (url, init) => {
    pedidas.push(url);
    assert.strictEqual(init.headers['Content-Type'], 'image/png');
    return resp(200);
  };
  const r = await svc.uploadImage('data:image/png;base64,' + Buffer.from('png').toString('base64'), 'aviso_1.png', 'folder123', 'image/png', 'Avisos - Los Pinos');
  assert.strictEqual(r.success, true);
  assert.ok(r.directLink.startsWith(`${CFG.url}/storage/v1/object/public/gopase-archivos/avisos-los-pinos/`));
  assert.strictEqual(r.fileUrl, r.directLink);
  assert.ok(pedidas.every((u) => u.startsWith(CFG.url)), 'no debe llamar a Apps Script');
  assert.strictEqual(svc.hostSupabase(), 'proyecto.supabase.co');
});

test('DriveService: rechaza tipos no permitidos y archivos de más de 10 MB', async () => {
  const svc = new DriveService(envDe({ SUPABASE_URL: CFG.url, SUPABASE_SERVICE_ROLE_KEY: CFG.key }));
  svc.fetchFn = async () => { throw new Error('no debería llamar'); };
  const html = await svc.uploadImage(Buffer.from('x').toString('base64'), 'a.html', '', 'text/html');
  assert.strictEqual(html.success, false);
  const grande = await svc.uploadImage(Buffer.alloc(s.MAX_BYTES + 1).toString('base64'), 'a.jpg', '', 'image/jpeg');
  assert.strictEqual(grande.success, false);
});

test('DriveService: borra en Supabase las URLs nuevas y manda a Apps Script las de Drive', async () => {
  const svc = new DriveService(envDe({ SUPABASE_URL: CFG.url, SUPABASE_SERVICE_ROLE_KEY: CFG.key }));
  let cuerpo = null;
  svc.fetchFn = async (url, init) => {
    assert.strictEqual(url, `${CFG.url}/storage/v1/object/gopase-archivos`);
    assert.strictEqual(init.method, 'DELETE');
    cuerpo = JSON.parse(init.body);
    return resp(200);
  };
  const r = await svc.deleteImage(s.urlPublica(CFG, 'pagos/2026/12/u_c.jpg'));
  assert.strictEqual(r.success, true);
  assert.deepStrictEqual(cuerpo, { prefixes: ['pagos/2026/12/u_c.jpg'] });
  // Sin SCRIPT_URL, una URL de Drive no se puede borrar (y no se toca Supabase).
  svc.fetchFn = async () => { throw new Error('no debería llamar'); };
  const drive = await svc.deleteImage('https://drive.google.com/uc?id=abc');
  assert.strictEqual(drive.success, false);
});

test('DriveService: sin Supabase sigue usando Apps Script (comportamiento anterior)', async () => {
  const svc = new DriveService(envDe({}));
  assert.strictEqual(svc.hostSupabase(), null);
  const r = await svc.uploadImage(Buffer.from('x').toString('base64'), 'a.jpg');
  assert.strictEqual(r.success, false);
  assert.match(r.message, /SCRIPT_URL/);
});
