// Imágenes y comprobantes en Cloudflare R2 (reemplaza la subida a Drive vía Apps Script).
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const r2 = require(path.join(dist, 'drive/r2-storage.js'));
const { DriveService } = require(path.join(dist, 'drive/drive.service.js'));

const ENV = {
  R2_ACCOUNT_ID: 'cuenta123',
  R2_ACCESS_KEY_ID: 'id-de-prueba',
  R2_SECRET_ACCESS_KEY: 'secreto-de-prueba',
  R2_BUCKET: 'gopase-qa',
  R2_PUBLIC_URL: 'https://pub-abc.r2.dev/',
};
const CFG = r2.configDesdeEnv((k) => ENV[k]);
const envDe = (obj) => ({ get: (k, d) => (obj[k] !== undefined ? obj[k] : d) });
const resp = (status, body = '') => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('configDesdeEnv: exige las cinco variables y una URL pública https', () => {
  assert.deepStrictEqual(CFG, {
    endpoint: 'https://cuenta123.r2.cloudflarestorage.com',
    accessKeyId: 'id-de-prueba',
    secretAccessKey: 'secreto-de-prueba',
    bucket: 'gopase-qa',
    publicUrl: 'https://pub-abc.r2.dev',
  });
  assert.strictEqual(r2.configDesdeEnv((k) => ({ ...ENV, R2_BUCKET: '' })[k]), null);
  assert.strictEqual(r2.configDesdeEnv((k) => ({ ...ENV, R2_PUBLIC_URL: 'http://inseguro.com' })[k]), null);
});

test('rutaObjeto: carpeta saneada, año/mes, uuid y extensión; nunca un segmento "d"', () => {
  assert.strictEqual(
    r2.rutaObjeto('Comprobante Marzo.JPG', 'image/jpeg', 'Avisos - Conjunto Álamos', new Date(2026, 2, 5), 'u1'),
    'avisos-conjunto-alamos/2026/03/u1_comprobante-marzo.jpg',
  );
  assert.strictEqual(r2.rutaObjeto('x', 'application/pdf', 'd', new Date(2026, 0, 1), 'u2'), 'general/2026/01/u2_archivo.pdf');
});

test('urlPublica y rutaDesdeUrl son inversas; URLs de Drive u otro host no se reconocen', () => {
  const ruta = 'soporte/2026/12/u3_foto.png';
  const url = r2.urlPublica(CFG, ruta);
  assert.strictEqual(url, 'https://pub-abc.r2.dev/soporte/2026/12/u3_foto.png');
  assert.strictEqual(r2.rutaDesdeUrl(CFG, url), ruta);
  assert.strictEqual(r2.rutaDesdeUrl(CFG, 'https://drive.google.com/uc?id=abc'), null);
  assert.strictEqual(r2.rutaDesdeUrl(CFG, 'https://pub-otro.r2.dev/a.png'), null);
  assert.strictEqual(r2.hostDe(CFG), 'pub-abc.r2.dev');
});

test('fetchFirmado firma con SigV4 (región auto, servicio s3)', async () => {
  const original = global.fetch;
  let pedido = null;
  global.fetch = async (req) => { pedido = req; return new Response('', { status: 200 }); };
  try {
    await r2.subir(CFG, r2.fetchFirmado(CFG), Buffer.from('hola'), 'a/2026/12/u_x.jpg', 'image/jpeg');
  } finally {
    global.fetch = original;
  }
  assert.strictEqual(pedido.method, 'PUT');
  assert.strictEqual(pedido.url, 'https://cuenta123.r2.cloudflarestorage.com/gopase-qa/a/2026/12/u_x.jpg');
  const auth = pedido.headers.get('authorization') || '';
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=id-de-prueba\/\d{8}\/auto\/s3\/aws4_request/);
  assert.ok(!auth.includes('secreto-de-prueba'), 'el secreto nunca viaja en la cabecera');
});

test('subir: un error de R2 se propaga con el estado HTTP', async () => {
  const fetchFn = async () => resp(403, '<Error><Code>AccessDenied</Code></Error>');
  await assert.rejects(() => r2.subir(CFG, fetchFn, Buffer.from('x'), 'a.jpg', 'image/jpeg'), /HTTP 403/);
});

test('DriveService: con R2 configurado sube ahí y devuelve la URL pública', async () => {
  const svc = new DriveService(envDe({ ...ENV, SCRIPT_URL: 'https://script.google.com/x' }));
  const pedidas = [];
  svc.fetchR2 = async (url, init) => {
    pedidas.push(url);
    assert.strictEqual(init.method, 'PUT');
    assert.strictEqual(init.headers['Content-Type'], 'image/png');
    return resp(200);
  };
  const r = await svc.uploadImage('data:image/png;base64,' + Buffer.from('png').toString('base64'), 'aviso_1.png', 'folder123', 'image/png', 'Avisos - Los Pinos');
  assert.strictEqual(r.success, true);
  assert.ok(r.directLink.startsWith('https://pub-abc.r2.dev/avisos-los-pinos/'));
  assert.strictEqual(r.fileUrl, r.directLink);
  assert.ok(pedidas.every((u) => u.startsWith('https://cuenta123.r2.cloudflarestorage.com/gopase-qa/')), 'no debe llamar a Apps Script');
  assert.strictEqual(svc.hostR2(), 'pub-abc.r2.dev');
});

test('DriveService: rechaza tipos no permitidos y archivos de más de 10 MB', async () => {
  const svc = new DriveService(envDe(ENV));
  svc.fetchR2 = async () => { throw new Error('no debería llamar'); };
  assert.strictEqual((await svc.uploadImage(Buffer.from('x').toString('base64'), 'a.html', '', 'text/html')).success, false);
  assert.strictEqual((await svc.uploadImage(Buffer.alloc(r2.MAX_BYTES + 1).toString('base64'), 'a.jpg', '', 'image/jpeg')).success, false);
});

test('DriveService: borra en R2 las URLs nuevas y manda a Apps Script las de Drive', async () => {
  const svc = new DriveService(envDe(ENV));
  let borrada = null;
  svc.fetchR2 = async (url, init) => {
    assert.strictEqual(init.method, 'DELETE');
    borrada = url;
    return resp(204);
  };
  const r = await svc.deleteImage('https://pub-abc.r2.dev/pagos/2026/12/u_c.jpg');
  assert.strictEqual(r.success, true);
  assert.strictEqual(borrada, 'https://cuenta123.r2.cloudflarestorage.com/gopase-qa/pagos/2026/12/u_c.jpg');
  // Sin SCRIPT_URL, una URL de Drive no se puede borrar (y no se toca R2).
  svc.fetchR2 = async () => { throw new Error('no debería llamar'); };
  assert.strictEqual((await svc.deleteImage('https://drive.google.com/uc?id=abc')).success, false);
});

test('DriveService: sin R2 sigue usando Apps Script (comportamiento anterior)', async () => {
  const svc = new DriveService(envDe({}));
  assert.strictEqual(svc.hostR2(), null);
  const r = await svc.uploadImage(Buffer.from('x').toString('base64'), 'a.jpg');
  assert.strictEqual(r.success, false);
  assert.match(r.message, /SCRIPT_URL/);
});
