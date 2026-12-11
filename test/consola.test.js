// Consola del superadmin: reglas puras.
// Ejecutar: npm run test:wsp
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const R = require(path.join(dist, 'consola/consola.rules.js'));

const dia = (d) => {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const x = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${x}`;
};
const hoy = new Date(2026, 11, 6); // 6 dic 2026
const mas = (n) => new Date(2026, 11, 6 + n);

test('enmascara teléfonos: solo los últimos 4 dígitos', () => {
  assert.strictEqual(R.enmascararTelefono('573001112233'), '…2233');
  assert.strictEqual(R.enmascararTelefono('573001112233@s.whatsapp.net'), '…2233');
  assert.strictEqual(R.enmascararTelefono('573001112233:12@s.whatsapp.net'), '…2233');
  assert.strictEqual(R.enmascararTelefono('+57 300 111 2233'), '…2233');
  assert.strictEqual(R.enmascararTelefono('12'), null);
  assert.strictEqual(R.enmascararTelefono(null), null);
});

test('teléfono del chat solo para @s.whatsapp.net; chatKey igual que el agente', () => {
  assert.strictEqual(R.telefonoDeChat('573001112233@s.whatsapp.net'), '573001112233');
  assert.strictEqual(R.telefonoDeChat('12345@lid'), '');
  assert.strictEqual(R.telefonoDeChat('123-456@g.us'), '');
  assert.strictEqual(R.chatKey('573001112233@s.whatsapp.net'), '573001112233@s_whatsapp_net');
  assert.strictEqual(R.chatKey('a.b#c$d/e[f]'), 'a_b_c_d_e_f_');
});

test('estado del plan: al día, gracia, vencido, prueba y sin plan', () => {
  const alDia = R.estadoPlan({ pagadoHasta: dia(mas(10)) }, 'Premium', hoy);
  assert.strictEqual(alDia.estado, 'al_dia');
  assert.strictEqual(alDia.fase, 'al_dia');
  assert.strictEqual(alDia.nombre, 'Premium');
  assert.strictEqual(alDia.venceEl, dia(mas(21))); // +1 fecha de pago, +10 gracia

  const gracia = R.estadoPlan({ pagadoHasta: dia(mas(-3)) }, null, hoy);
  assert.strictEqual(gracia.estado, 'al_dia');
  assert.strictEqual(gracia.fase, 'gracia');
  assert.strictEqual(gracia.nombre, null);

  const vencido = R.estadoPlan({ pagadoHasta: dia(mas(-16)) }, 'Básico', hoy);
  assert.strictEqual(vencido.estado, 'vencido');
  assert.strictEqual(vencido.diasParaVencimiento, -5);

  const prueba = R.estadoPlan({ trial: true, trialHasta: dia(mas(5)) }, 'Medio', hoy);
  assert.strictEqual(prueba.estado, 'prueba');

  const pruebaVencida = R.estadoPlan({ trial: true, trialHasta: dia(mas(-20)) }, null, hoy);
  assert.strictEqual(pruebaVencida.estado, 'vencido');

  const sin = R.estadoPlan({}, null, hoy);
  assert.strictEqual(sin.estado, 'sin_plan');
  assert.strictEqual(sin.venceEl, null);
});

test('estado del WhatsApp del conjunto', () => {
  assert.strictEqual(R.estadoWhatsappConjunto({ key: 'x', conectado: true, esperandoQr: false, lecturaPagos: null }, true), 'conectado');
  assert.strictEqual(R.estadoWhatsappConjunto({ key: 'x', conectado: false, esperandoQr: true, lecturaPagos: null }, false), 'sin_vincular');
  assert.strictEqual(R.estadoWhatsappConjunto(null, true), 'desconectado');
  assert.strictEqual(R.estadoWhatsappConjunto(null, false), 'sin_sesion');
});

test('alertas del conjunto en textos cortos', () => {
  const vencido = R.estadoPlan({ pagadoHasta: dia(mas(-16)) }, null, hoy);
  assert.deepStrictEqual(R.alertasConjunto({ plan: vencido, whatsapp: 'sin_vincular', tieneAdmin: true }), [
    'Plan vencido hace 5 días',
    'WhatsApp sin vincular',
  ]);
  const vencido1 = R.estadoPlan({ pagadoHasta: dia(mas(-12)) }, null, hoy);
  assert.deepStrictEqual(R.alertasConjunto({ plan: vencido1, whatsapp: 'conectado', tieneAdmin: true }), ['Plan vencido hace 1 día']);
  const gracia = R.estadoPlan({ pagadoHasta: dia(mas(-3)) }, null, hoy);
  assert.match(R.alertasConjunto({ plan: gracia, whatsapp: 'sin_sesion', tieneAdmin: true })[0], /^Pago del plan pendiente: se corta el /);
  const pruebaHoy = R.estadoPlan({ trial: true, trialHasta: dia(hoy) }, null, hoy);
  assert.deepStrictEqual(R.alertasConjunto({ plan: pruebaHoy, whatsapp: 'sin_sesion', tieneAdmin: true }), ['La prueba termina hoy']);
  const prueba2 = R.estadoPlan({ trial: true, trialHasta: dia(mas(2)) }, null, hoy);
  assert.deepStrictEqual(R.alertasConjunto({ plan: prueba2, whatsapp: 'sin_sesion', tieneAdmin: true }), ['La prueba termina en 2 días']);
  const ok = R.estadoPlan({ pagadoHasta: dia(mas(30)) }, null, hoy);
  assert.deepStrictEqual(R.alertasConjunto({ plan: ok, whatsapp: 'desconectado', tieneAdmin: false }), [
    'WhatsApp desconectado',
    'Sin administrador registrado',
  ]);
  assert.deepStrictEqual(R.alertasConjunto({ plan: ok, whatsapp: 'sin_sesion', tieneAdmin: true }), []);
});

test('alertas generales: niveles, rutas y orden', () => {
  const ahora = Date.UTC(2026, 11, 6, 15);
  const base = {
    ahora,
    ajustes: R.AJUSTES_DEFAULT,
    global: { conectado: true, ultimoPrivado: ahora - 3_600_000, caidasUltimaHora: 0 },
    entregas: R.resumenEntregas([]),
    casosAbiertos: 0,
    conjuntos: [],
    errores: null,
  };
  assert.deepStrictEqual(R.armarAlertas(base), []);

  const caido = R.armarAlertas({ ...base, global: { conectado: false, ultimoPrivado: null, caidasUltimaHora: 0 } });
  assert.strictEqual(caido.length, 1);
  assert.strictEqual(caido[0].tipo, 'whatsapp');
  assert.strictEqual(caido[0].nivel, 'alta');
  assert.strictEqual(caido[0].ruta, '/consola/whatsapp');

  const silencio = R.armarAlertas({ ...base, global: { conectado: true, ultimoPrivado: ahora - 30 * 3_600_000, caidasUltimaHora: 7 } });
  assert.deepStrictEqual(silencio.map((a) => a.nivel), ['alta', 'media']);
  // 30 h atrás desde las 10 a. m. de Colombia: 14 h de día del 5 dic + 3 h del 6.
  assert.match(silencio[1].titulo, /17 horas de día/);

  // Umbral en 0 = no avisar.
  const sinAviso = R.armarAlertas({
    ...base,
    ajustes: { ...R.AJUSTES_DEFAULT, alertaSinMensajesH: 0, alertaCaidasHora: 0 },
    global: { conectado: true, ultimoPrivado: ahora - 100 * 3_600_000, caidasUltimaHora: 50 },
  });
  assert.deepStrictEqual(sinAviso, []);

  const vencido = R.estadoPlan({ pagadoHasta: dia(mas(-16)) }, null, hoy);
  const otras = R.armarAlertas({
    ...base,
    casosAbiertos: 2,
    errores: { total: 3, graves: 0 },
    entregas: R.resumenEntregas([...Array(10)].map((_, i) => ({ estado: i < 6 ? 'sin_entregar' : 'leido' }))),
    conjuntos: [{ id: 'c1', nombre: 'Villa', plan: vencido, whatsapp: 'sin_vincular' }],
  });
  const porTipo = (t) => otras.filter((a) => a.tipo === t);
  assert.strictEqual(porTipo('agente')[0].titulo, '2 casos esperan respuesta');
  assert.strictEqual(porTipo('errores')[0].ruta, '/consola/errores');
  assert.strictEqual(porTipo('plan')[0].ruta, '/consola/cobros');
  assert.strictEqual(porTipo('plan')[0].conjunto, 'Villa');
  assert.ok(otras.some((a) => a.ruta === '/consola/conjuntos?c=c1' && a.nivel === 'baja'));
  assert.ok(otras.some((a) => a.titulo === '6 mensajes sin entregar hoy' && a.nivel === 'alta'));
  const niveles = otras.map((a) => a.nivel);
  assert.deepStrictEqual(niveles, [...niveles].sort((a, b) => ['alta', 'media', 'baja'].indexOf(a) - ['alta', 'media', 'baja'].indexOf(b)));
});

test('resumen y lista pública de entregas: sin teléfonos completos, recientes primero, máx 100', () => {
  const e = [
    { id: 'a', enviadoEn: 1000, sesion: '__default__', conjunto: 'villa', to: '573001112233@s.whatsapp.net', tipo: 'texto', estado: 'entregado' },
    { id: 'b', enviadoEn: 3000, sesion: 'villa', conjunto: 'villa', to: '573004445566@s.whatsapp.net', tipo: 'imagen', estado: 'leido' },
    { id: 'c', enviadoEn: 2000, sesion: 'villa', conjunto: 'villa', to: '573007778899@s.whatsapp.net', tipo: 'texto', estado: 'error' },
    { id: 'd', enviadoEn: 500, sesion: 'villa', conjunto: 'villa', to: '573007778800@s.whatsapp.net', tipo: 'texto', estado: 'sin_entregar' },
    { id: 'e', enviadoEn: 400, sesion: 'villa', conjunto: 'villa', to: '573007778801@s.whatsapp.net', tipo: 'texto', estado: 'enviado' },
  ];
  assert.deepStrictEqual(R.resumenEntregas(e), { total: 5, entregados: 1, leidos: 1, sinEntregar: 1, error: 1, enviados: 1 });
  const pub = R.entregasPublicas(e);
  assert.deepStrictEqual(pub.map((x) => x.id), ['b', 'c', 'a', 'd', 'e']);
  assert.strictEqual(pub[0].para, '…5566');
  assert.strictEqual(pub[0].hora, new Date(3000).toISOString());
  for (const x of pub) assert.ok(!/\d{5,}/.test(x.para));
  const muchas = [...Array(150)].map((_, i) => ({ id: String(i), enviadoEn: i, to: '573001112233', estado: 'enviado' }));
  assert.strictEqual(R.entregasPublicas(muchas, 100).length, 100);
  assert.strictEqual(R.entregasPublicas(muchas, 100)[0].id, '149');
});

test('casos: sin estado = abierto, pausa vigente, teléfono enmascarado y filtro', () => {
  const ahora = 1_000_000;
  const casos = {
    '-A': { ts: '2026-12-05T10:00:00.000Z', chat: '573001112233@s.whatsapp.net', usuario: 'ana', conjunto: 'Villa', motivo: 'Pidió asesor', mensaje: 'hola' },
    '-B': { ts: '2026-12-06T10:00:00.000Z', chat: '999@lid', telefono: '573004445566', usuario: 'luis', conjunto: 'Villa', motivo: 'x', mensaje: 'y', estado: 'respondido' },
    '-C': { ts: '2026-12-06T11:00:00.000Z', chat: '888@lid', usuario: 'eva', conjunto: 'Sol', motivo: 'x', mensaje: 'y', estado: 'devuelto' },
    '-D': { ts: '2026-12-06T12:00:00.000Z', chat: '777@lid', usuario: 'p', conjunto: 'Sol', motivo: 'x', mensaje: 'y', estado: 'raro' },
    malo: null,
  };
  const pausas = { [R.chatKey('573001112233@s.whatsapp.net')]: ahora + 5000, '999@lid': ahora - 1 };
  const abiertos = R.listarCasos(casos, pausas, 'abiertos', ahora);
  assert.deepStrictEqual(abiertos.map((c) => c.id), ['-D', '-A']);
  const a = abiertos.find((c) => c.id === '-A');
  assert.strictEqual(a.estado, 'abierto');
  assert.strictEqual(a.telefono4, '…2233');
  assert.strictEqual(a.chat, '…2233@s.whatsapp.net'); // sin el teléfono completo
  assert.strictEqual(abiertos[0].chat, '777@lid');
  assert.strictEqual(a.pausadoHasta, ahora + 5000);
  assert.strictEqual(abiertos[0].telefono4, null); // @lid sin teléfono
  const todos = R.listarCasos(casos, pausas, 'todos', ahora);
  assert.deepStrictEqual(todos.map((c) => c.id), ['-D', '-C', '-B', '-A']);
  const b = todos.find((c) => c.id === '-B');
  assert.strictEqual(b.telefono4, '…5566');
  assert.strictEqual(b.pausadoHasta, null); // pausa vencida
  assert.strictEqual(b.estado, 'respondido');
  assert.deepStrictEqual(R.listarCasos(null, null), []);
});

test('respuesta a un caso: no vacía y máximo 2000 caracteres', () => {
  assert.deepStrictEqual(R.validarRespuesta('  Hola  '), { ok: true, texto: 'Hola' });
  assert.strictEqual(R.validarRespuesta('   ').ok, false);
  assert.strictEqual(R.validarRespuesta(undefined).ok, false);
  assert.strictEqual(R.validarRespuesta(123).ok, false);
  assert.strictEqual(R.validarRespuesta('x'.repeat(2000)).ok, true);
  assert.strictEqual(R.validarRespuesta('x'.repeat(2001)).ok, false);
});

test('ajustes: valores por defecto, validación de tipos y rangos, PUT parcial', () => {
  assert.deepStrictEqual(R.normalizarAjustes(null), {
    alertaSinMensajesH: 3, alertaCaidasHora: 6, pedirMotivo: true, avisarAdmin: false, expiraModoAdminMin: 120,
    agenteActivo: true, alertasWhatsapp: true,
  });
  assert.strictEqual(R.normalizarAjustes({ agenteActivo: false }).agenteActivo, false);
  assert.strictEqual(R.normalizarAjustes({ alertasWhatsapp: 'no' }).alertasWhatsapp, true);
  const ag = R.validarAjustes({ agenteActivo: false, alertasWhatsapp: false }, R.AJUSTES_DEFAULT);
  assert.strictEqual(ag.ok, true);
  assert.strictEqual(ag.ajustes.agenteActivo, false);
  assert.strictEqual(ag.ajustes.alertasWhatsapp, false);
  assert.strictEqual(R.validarAjustes({ agenteActivo: 0 }, R.AJUSTES_DEFAULT).ok, false);
  assert.deepStrictEqual(R.normalizarAjustes({ alertaSinMensajesH: 12, alertaCaidasHora: '9', pedirMotivo: 'no', expiraModoAdminMin: 1 }), {
    ...R.AJUSTES_DEFAULT, alertaSinMensajesH: 12,
  });
  const ok = R.validarAjustes({ alertaCaidasHora: 0, avisarAdmin: true }, R.AJUSTES_DEFAULT);
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.ajustes, { ...R.AJUSTES_DEFAULT, alertaCaidasHora: 0, avisarAdmin: true });
  assert.strictEqual(R.validarAjustes({ alertaSinMensajesH: 169 }, R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes({ alertaSinMensajesH: 1.5 }, R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes({ expiraModoAdminMin: 4 }, R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes({ pedirMotivo: 'true' }, R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes({ otro: 1 }, R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes([], R.AJUSTES_DEFAULT).ok, false);
  assert.strictEqual(R.validarAjustes(null, R.AJUSTES_DEFAULT).ok, false);
});

test('umbrales de salud del agente: los de la consola si son válidos; si no, los de entorno', () => {
  assert.deepStrictEqual(R.umbralesSalud(null, 24, 6), { sinMensajesH: 24, caidasHora: 6 });
  assert.deepStrictEqual(R.umbralesSalud({ alertaSinMensajesH: 0, alertaCaidasHora: 3 }, 24, 6), { sinMensajesH: 0, caidasHora: 3 });
  assert.deepStrictEqual(R.umbralesSalud({ alertaSinMensajesH: -1, alertaCaidasHora: 'x' }, 10, 2), { sinMensajesH: 10, caidasHora: 2 });
});

test('ingresos: conjunto por id o nombre, motivo obligatorio si se pide, vigencia', () => {
  const conjuntos = [{ id: 'C-1', nombre: 'Villa Mayra' }, { id: 'C-2', nombre: 'Sol' }];
  assert.strictEqual(R.buscarConjunto(conjuntos, 'villa mayra').id, 'C-1');
  assert.strictEqual(R.buscarConjunto(conjuntos, 'c-2').nombre, 'Sol');
  assert.strictEqual(R.buscarConjunto(conjuntos, 'nada'), null);
  assert.strictEqual(R.buscarConjunto(conjuntos, ''), null);

  assert.strictEqual(R.validarIngreso({ conjunto: 'Sol' }, true).ok, false);
  assert.deepStrictEqual(R.validarIngreso({ conjunto: ' Sol ' }, false), { ok: true, conjunto: 'Sol', motivo: '' });
  assert.deepStrictEqual(R.validarIngreso({ conjunto: 'Sol', motivo: ' Soporte ' }, true), { ok: true, conjunto: 'Sol', motivo: 'Soporte' });
  assert.strictEqual(R.validarIngreso({}, false).ok, false);
  assert.strictEqual(R.validarIngreso({ conjunto: 'Sol', motivo: 5 }, false).ok, false);
  assert.strictEqual(R.validarIngreso({ conjunto: 'Sol', motivo: 'x'.repeat(301) }, false).ok, false);

  const ahora = Date.parse('2026-12-06T12:00:00.000Z');
  assert.strictEqual(R.ingresoActivo({ ts: '2026-12-06T11:00:00.000Z' }, 120, ahora), true);
  assert.strictEqual(R.ingresoActivo({ ts: '2026-12-06T09:00:00.000Z' }, 120, ahora), false);
  assert.strictEqual(R.ingresoActivo({ ts: '2026-12-06T11:59:00.000Z', salioEn: '2026-12-06T11:59:30.000Z' }, 120, ahora), false);
  assert.strictEqual(R.ingresoActivo({}, 120, ahora), false);
});

test('modo administrador: solo el superadmin con id válido activa X-Modo-Admin', () => {
  const { modoAdminDe } = require(path.join(__dirname, '../dist/activity-audit/core/modo-admin.js'));
  const req = (rol, h) => ({ user: { rol }, headers: h === undefined ? {} : { 'x-modo-admin': h } });
  assert.strictEqual(modoAdminDe(req('superAdmin', '-Nabc_123')), '-Nabc_123');
  assert.strictEqual(modoAdminDe(req('admin', '-Nabc_123')), null);
  assert.strictEqual(modoAdminDe(req('superAdmin')), null);
  assert.strictEqual(modoAdminDe(req('superAdmin', 'a/b')), null);
  assert.strictEqual(modoAdminDe({ headers: { 'x-modo-admin': 'x' } }), null);
});

test('alertasConjunto: sin método de pago ni pasarela se avisa', () => {
  const alDia = R.estadoPlan({ pagadoHasta: '2099-12-31' }, 'Premium', new Date('2026-12-11T12:00:00Z'));
  assert.ok(R.alertasConjunto({ plan: alDia, whatsapp: 'conectado', tieneAdmin: true, tieneMedioPago: false }).includes('Sin método de pago ni pasarela'));
  assert.ok(!R.alertasConjunto({ plan: alDia, whatsapp: 'conectado', tieneAdmin: true, tieneMedioPago: true }).includes('Sin método de pago ni pasarela'));
  // Sin el dato (llamadas antiguas) no se inventa la alerta.
  assert.ok(!R.alertasConjunto({ plan: alDia, whatsapp: 'conectado', tieneAdmin: true }).includes('Sin método de pago ni pasarela'));
});
