// Agente de atención de GoPase (WhatsApp global): reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'agente/agente.rules.js'));

const usuarios = [
  { usuario: 'ana', nombre: 'Ana', rol: 'propietario', conjunto: 'Villa', phone: '3001112233' },
  { usuario: 'ana_admin', nombre: 'Ana', rol: 'admin', conjunto: 'Villa', phone: '+57 300 111 2233' },
  { usuario: 'luis', nombre: 'Luis', rol: 'inquilino', conjunto: 'Villa', phone: '3005556677', inquilino: { propietario: 'ana' } },
  { usuario: 'vig', nombre: 'Portero', rol: 'vigilante', conjunto: 'Villa', phone: '3009998877' },
  { usuario: 'borrado', nombre: 'X', rol: 'propietario', conjunto: 'Villa', phone: '3004443322', eliminado: true },
];

test('número desconocido o sin rol atendible: no se atiende', () => {
  assert.strictEqual(R.usuarioPorTelefono(usuarios, '573001234567'), null);
  assert.strictEqual(R.usuarioPorTelefono(usuarios, '3009998877'), null); // vigilante
  assert.strictEqual(R.usuarioPorTelefono(usuarios, '3004443322'), null); // eliminado
  assert.strictEqual(R.usuarioPorTelefono(usuarios, '123'), null);
});

test('identifica por los últimos 10 dígitos y prefiere admin sobre propietario', () => {
  const u = R.usuarioPorTelefono(usuarios, '573001112233');
  assert.strictEqual(u.usuario, 'ana_admin');
  assert.strictEqual(u._rol, 'admin');
  assert.strictEqual(R.usuarioPorTelefono(usuarios, '3005556677')._rol, 'inquilino');
});

test('superadmin que también es propietario: se le atiende como propietario', () => {
  const lista = [
    { usuario: 'jefe', nombre: 'Jefe', rol: 'superAdmin', phone: '3007778899' },
    { usuario: 'jefe_casa', nombre: 'Jefe', rol: 'propietario', conjunto: 'Villa', phone: '3007778899' },
    { usuario: 'solo_super', nombre: 'S', rol: 'superadmin', phone: '3001110000' },
  ];
  assert.strictEqual(R.usuarioPorTelefono(lista, '573007778899')._rol, 'propietario');
  assert.strictEqual(R.usuarioPorTelefono(lista, '3001110000')._rol, 'superadmin');
});

test('pideHumano detecta cuando quieren una persona', () => {
  for (const t of ['quiero hablar con un asesor', 'Necesito una PERSONA', 'me pueden llamar?', 'hablar con alguien por favor', 'atención humana']) {
    assert.ok(R.pideHumano(t), t);
  }
  for (const t of ['cuánto debo', 'cómo pago la administración', 'gracias']) assert.ok(!R.pideHumano(t), t);
});

test('estadoPago en palabras', () => {
  assert.strictEqual(R.estadoPago('Confirmado'), 'confirmado');
  assert.match(R.estadoPago('Pendiente'), /por confirmar/);
  assert.strictEqual(R.estadoPago('rechazado'), 'rechazado');
});

test('ultimosPagos: solo los del usuario, más recientes primero', () => {
  const pagos = [
    { usuario: 'ana', concepto: 'Ene', fecha: '2026-01-05' },
    { usuario: 'otro', concepto: 'X', fecha: '2026-12-01' },
    { usuario: 'ANA', concepto: 'Mar', fecha: '2026-03-05' },
    { usuario: 'ana', concepto: 'Feb', fecha: '2026-02-05' },
  ];
  assert.deepStrictEqual(R.ultimosPagos(pagos, 'ana', 2).map((p) => p.concepto), ['Mar', 'Feb']);
});

test('textoContexto: deuda, pagos y cuentas del residente; resumen del admin', () => {
  const t = R.textoContexto({
    nombre: 'Ana', rol: 'propietario', conjunto: 'Villa', unidad: '16B',
    deuda: { meses: ['Octubre 2026', 'Noviembre 2026'], total: 300000 },
    pagos: [{ concepto: 'Septiembre', valor: 150000, fecha: '2026-09-03', estado: 'Pendiente' }],
    metodos: ['Llave Bre-B @villa'],
  });
  assert.match(t, /Octubre 2026, Noviembre 2026/);
  assert.match(t, /\$300\.000/);
  assert.match(t, /por confirmar/);
  assert.match(t, /Llave Bre-B @villa/);
  const a = R.textoContexto({ nombre: 'Admin', rol: 'admin', conjunto: 'Villa', admin: { pagosPorConfirmar: 4, deudores: 7, carteraTotal: 1050000 } });
  assert.match(a, /Pagos por confirmar en su conjunto: 4/);
  assert.doesNotMatch(a, /Meses en mora/);
  assert.match(R.textoContexto({ nombre: 'Ana', rol: 'propietario', conjunto: 'Villa', deuda: { meses: [], total: 0 } }), /al día/);
});

test('promptAgente incluye guía, datos, historial y pide JSON', () => {
  const p = R.promptAgente({ contexto: 'Nombre: Ana', historial: [{ r: 'u', t: 'hola', ts: 1 }, { r: 'a', t: '¡Hola Ana!', ts: 2 }], mensaje: '¿cuánto debo?', hoy: '1 de diciembre de 2026' });
  assert.match(p, /GoPase es la app/);
  assert.match(p, /Nombre: Ana/);
  assert.match(p, /Usuario: hola\nAgente: ¡Hola Ana!/);
  assert.match(p, /¿cuánto debo\?/);
  assert.match(p, /"escalar"/);
});

test('leerRespuestaAgente valida la salida de la IA', () => {
  assert.deepStrictEqual(R.leerRespuestaAgente({ respuesta: ' Hola ', escalar: true, motivo: 'x' }), { respuesta: 'Hola', escalar: true, motivo: 'x' });
  assert.strictEqual(R.leerRespuestaAgente({ respuesta: '' }), null);
  assert.strictEqual(R.leerRespuestaAgente(null), null);
  assert.strictEqual(R.leerRespuestaAgente({ respuesta: 'ok', escalar: 'true' }).escalar, false);
});

test('textoEscalamiento lleva quién, conjunto, teléfono y mensaje', () => {
  const t = R.textoEscalamiento({ nombre: 'Ana', rol: 'propietario', conjunto: 'Villa', unidad: '16B', telefono: '573001112233', mensaje: 'no me deja entrar', motivo: 'Pidió asesor' });
  assert.match(t, /Ana · propietario · Villa · 16B/);
  assert.match(t, /\+57 3001112233/);
  assert.match(t, /no me deja entrar/);
  assert.match(t, /Pidió asesor/);
});

test('LimitadorMensajes: avisa una vez al pasar el límite y luego silencio', () => {
  const l = new R.LimitadorMensajes(2, 1000);
  assert.strictEqual(l.registrar('a', 0), 'ok');
  assert.strictEqual(l.registrar('a', 10), 'ok');
  assert.strictEqual(l.registrar('a', 20), 'aviso');
  assert.strictEqual(l.registrar('a', 30), 'silencio');
  assert.strictEqual(l.registrar('a', 2000), 'ok'); // ventana vencida
  assert.strictEqual(l.registrar('b', 30), 'ok');
});

test('proximoMesPorPagar: primer mes pendiente o disponible (salta pagados, en revisión y no aplica)', () => {
  const P = 'Pagado', C = 'Por confirmar', D = 'Disponible', N = 'No aplica', M = 'Pendiente';
  // Al día hasta diciembre 2026: el próximo es enero 2027 (no enero 2026).
  assert.strictEqual(R.proximoMesPorPagar([{ anio: 2027, estados: Array(12).fill(D) }, { anio: 2026, estados: Array(12).fill(P) }]), 'Enero 2027');
  assert.strictEqual(R.proximoMesPorPagar([{ anio: 2026, estados: [N, N, P, C, M, D, D, D, D, D, D, D] }]), 'Mayo 2026');
  assert.strictEqual(R.proximoMesPorPagar([{ anio: 2026, estados: Array(12).fill(P) }]), '');
});

test('textoZona y datos del conjunto en el contexto', () => {
  assert.strictEqual(R.textoZona({ nombre: 'Salón social', horaApertura: '8:00', horaCierre: '22:00', precioHora: '20000' }), 'Salón social (8:00–22:00, $20.000/hora)');
  assert.strictEqual(R.textoZona({ nombre: 'Cancha', precioHora: '0' }), 'Cancha (sin costo)');
  assert.strictEqual(R.textoZona({}), '');
  const t = R.textoContexto({
    nombre: 'Wilmer', rol: 'propietario', conjunto: 'Villa Mayra 2 & 3', deuda: { meses: [], total: 0 }, proximoMes: 'Enero 2027',
    infoConjunto: { administrador: 'Ana Pérez', contactoAdministracion: '3001234567', cuota: 60000, diasGracia: 10, zonas: ['Salón social (sin costo)'] },
  });
  assert.match(t, /Próximo mes por pagar: Enero 2027/);
  assert.match(t, /Administrador\(a\): Ana Pérez/);
  assert.match(t, /Número de contacto de la administración: 3001234567/);
  assert.match(t, /\$60\.000 al mes/);
  assert.match(t, /hasta el día 10/);
  assert.match(t, /Salón social/);
});

test('el prompt pide responder preguntas generales del conjunto sin escalar', () => {
  const p = R.promptAgente({ contexto: 'x', historial: [], mensaje: '¿quién es el administrador?', hoy: 'hoy' });
  assert.match(p, /preguntas generales del conjunto/);
  assert.match(p, /NO es motivo para escalar/);
});

test('contactoAdministracion: solo nombre y número (del conjunto o del usuario admin)', () => {
  const usuarios = [
    { usuario: 'adm', nombre: 'Ana Pérez', rol: 'admin', conjunto: 'Villa', phone: '3001234567', email: 'ana@x.co', docNum: '123' },
    { usuario: 'otro', nombre: 'Otro', rol: 'admin', conjunto: 'Otra', phone: '3009999999' },
  ];
  assert.deepStrictEqual(R.contactoAdministracion({ nombre: 'Villa' }, usuarios), { nombre: 'Ana Pérez', telefono: '+57 3001234567' });
  assert.deepStrictEqual(R.contactoAdministracion({ nombre: 'Villa', adminNombre: 'Admin Villa', adminWhatsapp: '573110001122' }, usuarios), { nombre: 'Admin Villa', telefono: '+57 3110001122' });
  assert.deepStrictEqual(R.contactoAdministracion({ nombre: 'Sin admin' }, usuarios), { nombre: undefined, telefono: undefined });
  const p = R.promptAgente({ contexto: 'x', historial: [], mensaje: 'y', hoy: 'z' });
  assert.match(p, /SOLO puedes dar su nombre y su número de contacto/);
});

test('el prompt da el enlace de ingreso y prohíbe compartir credenciales', () => {
  const p = R.promptAgente({ contexto: 'x', historial: [], mensaje: '¿cómo entro a la app?', hoy: 'hoy', appUrl: 'https://app.ejemplo' });
  assert.match(p, /Ingreso a la app: https:\/\/app\.ejemplo/);
  assert.match(p, /dar el enlace de ingreso \(https:\/\/app\.ejemplo\)/);
  assert.match(p, /NUNCA compartas datos sensibles: contraseñas/);
  assert.match(p, /el agente nunca envía contraseñas/);
  // Sin URL configurada no se inventa ninguna.
  assert.doesNotMatch(R.promptAgente({ contexto: 'x', historial: [], mensaje: 'y', hoy: 'z' }), /Ingreso a la app:/);
});

// ---------------------------------------------------------------------------
// Salud del número global (alertas al superadmin)
// ---------------------------------------------------------------------------
const H = 3_600_000;
const OP = { sinMensajesMs: 24 * H, maxCaidasHora: 6, silencioCaidasMs: 3 * H };

test('salud: avisa una vez si está conectado y sin chats privados 24 h, y se rearma al llegar uno', () => {
  const t0 = 1_000 * H;
  const s = { conectado: true, ultimoPrivado: t0, caidas: [] };
  let r = R.revisarSaludGlobal(s, R.ESTADO_SALUD_INICIAL, t0 + 23 * H, OP);
  assert.strictEqual(r.avisos.length, 0);
  r = R.revisarSaludGlobal(s, r.estado, t0 + 25 * H, OP);
  assert.strictEqual(r.avisos.length, 1);
  assert.match(r.avisos[0], /no ha recibido ningún chat privado en 25 h/);
  assert.match(r.avisos[0], /Dispositivos vinculados/);
  // No se repite.
  r = R.revisarSaludGlobal(s, r.estado, t0 + 40 * H, OP);
  assert.strictEqual(r.avisos.length, 0);
  // Llega un mensaje: se rearma y vuelve a avisar 24 h después.
  const s2 = { ...s, ultimoPrivado: t0 + 41 * H };
  r = R.revisarSaludGlobal(s2, r.estado, t0 + 42 * H, OP);
  assert.strictEqual(r.avisos.length, 0);
  assert.strictEqual(r.estado.sinMensajesDesde, 0);
  r = R.revisarSaludGlobal(s2, r.estado, t0 + 66 * H, OP);
  assert.strictEqual(r.avisos.length, 1);
});

test('salud: sin conexión o con el aviso apagado no se manda "sin mensajes"', () => {
  const s = { conectado: false, ultimoPrivado: 0, caidas: [] };
  assert.strictEqual(R.revisarSaludGlobal(s, R.ESTADO_SALUD_INICIAL, 100 * H, OP).avisos.length, 0);
  const on = { ...s, conectado: true };
  assert.strictEqual(R.revisarSaludGlobal(on, R.ESTADO_SALUD_INICIAL, 100 * H, { ...OP, sinMensajesMs: 0 }).avisos.length, 0);
});

test('salud: avisa reconexiones frecuentes (solo la última hora) y se calla 3 h', () => {
  const t = 500 * H;
  const caidas = [t - 2 * H, t - 50 * 60_000, t - 40 * 60_000, t - 30 * 60_000, t - 20 * 60_000, t - 10 * 60_000];
  const s = { conectado: true, ultimoPrivado: t, caidas };
  // 5 caídas en la última hora (la de hace 2 h no cuenta): no avisa.
  let r = R.revisarSaludGlobal(s, R.ESTADO_SALUD_INICIAL, t, OP);
  assert.strictEqual(r.avisos.length, 0);
  const s6 = { ...s, caidas: [...caidas, t - 60_000] };
  r = R.revisarSaludGlobal(s6, r.estado, t, OP);
  assert.strictEqual(r.avisos.length, 1);
  assert.match(r.avisos[0], /se cayó 6 veces en la última hora/);
  r = R.revisarSaludGlobal(s6, r.estado, t + H, OP);
  assert.strictEqual(r.avisos.length, 0);
  r = R.revisarSaludGlobal({ ...s6, caidas: s6.caidas.map((x) => x + 3 * H) }, r.estado, t + 3 * H, OP);
  assert.strictEqual(r.avisos.length, 1);
});
