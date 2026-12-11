// Acuerdo de pago como documento: texto editable, número, firma del propietario, PDF y verificación.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const D = require(path.join(__dirname, '../dist/agreements/acuerdo-documento.rules.js'));
const E = require(path.join(__dirname, '../dist/payments/estado-cuenta.rules.js'));
const { pdfAcuerdo } = require(path.join(__dirname, '../dist/agreements/acuerdo-pdf.js'));
const { AgreementsService } = require(path.join(__dirname, '../dist/agreements/agreements.service.js'));

test('cláusulas: texto por defecto con días de gracia, y texto propio de la administración', () => {
  const c = D.clausulas('', { diasGracia: 7 });
  assert.strictEqual(c.length, 7);
  assert.strictEqual(c[2].titulo, 'Plazo de gracia');
  assert.match(c[2].texto, /hasta 7 días/);
  const p = D.clausulas('Primera. Paga a tiempo.\n\nSin título y sin punto inicial largo', {});
  assert.deepStrictEqual(p[0], { titulo: 'Primera', texto: 'Paga a tiempo.' });
  assert.strictEqual(p.length, 2);
  assert.strictEqual(D.limpiarTexto('a\r\n\r\n\r\n\r\nb   c', 100), 'a\n\nb c');
  assert.strictEqual(D.numeroAcuerdo(2026, 3), 'AP-2026-0003');
});

test('un acuerdo que se firma en la app no rige hasta la firma del propietario', () => {
  const base = { estado: 'activo', abonoInicialEstado: 'aceptado', cuotas: [{ estado: 'pagado' }], mesesCubiertos: [{ mes: 'Enero', anio: 2026 }] };
  const hoy = new Date(2026, 5, 1, 12);
  assert.ok(E.acuerdoVigente([base], hoy), 'acuerdo antiguo (sin requiereFirma) sigue igual');
  assert.strictEqual(E.acuerdoVigente([{ ...base, requiereFirma: true }], hoy), null);
  assert.ok(E.acuerdoVigente([{ ...base, requiereFirma: true, firmaPropietario: { fecha: '2026-05-01T10:00:00Z' } }], hoy));
  assert.strictEqual(D.estadoDocumentoAcuerdo({ estado: 'activo', requiereFirma: true }), 'por_firmar');
  assert.strictEqual(D.estadoDocumentoAcuerdo({ estado: 'incumplido' }), 'terminado');
});

function montar(marca = {}) {
  const store = {};
  const ref = (p) => ({
    get: async () => ({ exists: () => p in store, val: () => store[p] }),
    set: async (v) => { store[p] = v; },
    update: async (v) => { store[p] = { ...(store[p] || {}), ...v }; },
    transaction: async (fn) => { store[p] = fn(store[p]); return { snapshot: { val: () => store[p] } }; },
  });
  const fb = { isEnabled: () => true, db: () => ({ ref }) };
  const avisos = { marca: async () => ({ conjunto: 'Los Pinos', firmanteNombre: 'Luis Pérez', firmanteCargo: 'Administrador', textoAcuerdo: '', ...marca }) };
  return { svc: new AgreementsService(fb, avisos, { get: () => 'https://gopasehome.site' }), store };
}

test('crear: número consecutivo, código verificable, copia del texto y si requiere firma', async () => {
  const { svc, store } = montar({ textoAcuerdo: 'Única. Texto propio del conjunto.' });
  const r = await svc.create({ id: 'a1', conjunto: 'Los Pinos', usuario: 'ana', montoTotal: 600000, clausulasAdicionales: '  Entrega llaves del depósito.  ' });
  assert.strictEqual(r.success, true);
  const a = store['mirror/acuerdos/a1'];
  assert.match(a.numero, /^AP-\d{4}-0001$/);
  assert.match(a.codigo, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.strictEqual(a.textoClausulas, 'Única. Texto propio del conjunto.');
  assert.strictEqual(a.clausulasAdicionales, 'Entrega llaves del depósito.');
  assert.strictEqual(a.requiereFirma, true);
  assert.deepStrictEqual(store[`mirror/documentosVerificables/${a.codigo.replace('-', '')}`], { tipo: 'acuerdo', id: 'a1' });
  await svc.create({ id: 'a2', conjunto: 'Los Pinos', usuario: 'beto', firmaUrl: 'https://foto-del-papel' });
  assert.match(store['mirror/acuerdos/a2'].numero, /-0002$/);
  assert.strictEqual(store['mirror/acuerdos/a2'].requiereFirma, false, 'firmado en papel: no se pide firma en la app');
  // Las cláusulas adicionales se pueden cambiar hasta que el propietario firme.
  assert.strictEqual((await svc.update('a1', { clausulasAdicionales: 'Otra' })).success, true);
  store['mirror/acuerdos/a1'].firmaPropietario = { fecha: '2026-12-11T20:00:00Z' };
  assert.strictEqual((await svc.update('a1', { clausulasAdicionales: 'Cambio tardío' })).success, false);
});

test('PDF: se genera con varias páginas si hay muchas cuotas', async () => {
  const cuotas = Array.from({ length: 24 }, (_, i) => ({ n: i + 1, fechaVencimiento: `2027-${String((i % 12) + 1).padStart(2, '0')}-10`, monto: 50000 }));
  const buf = pdfAcuerdo({
    conjunto: 'Los Pinos', numero: 'AP-2026-0001', codigo: 'ABCD-EFGH', unidad: 'Casa 1', propietario: 'Ana Ruiz', usuario: 'ana',
    montoTotal: 1300000, abono: 100000, cuotas, diasGracia: 5, meses: ['Enero 2026', 'Febrero 2026'], condonacion: 80000,
    clausulas: D.clausulas('', { diasGracia: 5 }), adicionales: 'Texto adicional.',
    admin: { nombre: 'Luis Pérez', cargo: 'Administrador' }, propietarioFirma: null, qr: [[true]], urlVerificacion: 'gopasehome.site/verificar/ABCD-EFGH',
  });
  const s = buf.toString('latin1');
  assert.ok(s.startsWith('%PDF'));
  const paginas = Number((s.match(/\/Count (\d+)/) || [])[1]);
  assert.ok(paginas >= 2, `páginas: ${paginas}`);
});
