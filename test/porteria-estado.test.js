// Portería: estado de la unidad con la regla única y documento oculto (HU-R4.4).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { HomeService, ocultarDocumento } = require(path.join(__dirname, '../dist/home/home.service.js'));

test('documento oculto salvo los 3 últimos dígitos', () => {
  assert.strictEqual(ocultarDocumento('1020304050'), '•••••••050');
  assert.strictEqual(ocultarDocumento('12345'), '••345');
  assert.strictEqual(ocultarDocumento('12'), '');
  assert.strictEqual(ocultarDocumento(undefined), '');
});

test('portería recibe el estado de la unidad; el inquilino hereda el de su propietario', async () => {
  const anio = new Date().getFullYear();
  const users = [
    { usuario: 'carlos', nombre: 'Carlos', rol: 'propietario', conjunto: 'Villa', parcela: 'Casa 7', documentNumber: '1020304050' },
    { usuario: 'marta', nombre: 'Marta', rol: 'propietario', conjunto: 'Villa', parcela: 'Casa 9' },
    { usuario: 'ana', nombre: 'Ana', rol: 'inquilino', conjunto: 'Villa', documentNumber: '998877', inquilino: { propietario: 'carlos', inicio: '2020-01-01', fin: '2099-12-31' } },
  ];
  const payments = {
    readCollection: async (c) => (c === 'usuarios' ? users : []),
    datosDelAlcance: async () => ({ pagos: [], usuarios: users }),
    getAlDiaReport: async () => ({
      propietarios: [{ usuario: 'carlos', alDia: true, estado: 'con_acuerdo' }, { usuario: 'marta', alDia: false, estado: 'en_mora' }],
      totalAlDia: 1, totalMora: 1,
    }),
  };
  let ver = true;
  const svc = new HomeService({ read: async () => [] }, payments, { porteriaVeEstado: async () => ver });
  svc.readReportesConTope = async () => [];
  const r = await svc.getDashboard({ role: 'vigilante', complex: 'Villa', username: 'vigi', year: anio });
  const por = (u) => r.usuarios.find((x) => x.username === u);
  assert.strictEqual(por('carlos').estado, 'con_acuerdo');
  assert.strictEqual(por('carlos').documentoOculto, '•••••••050');
  assert.strictEqual(por('marta').estado, 'en_mora');
  assert.strictEqual(por('ana').estado, 'con_acuerdo', 'el inquilino ve el estado de su casa');
  assert.strictEqual(por('ana').documentoOculto, '•••877');
  assert.ok(r.usuarios.every((u) => !('paymentAmount' in u)), 'sin montos');
  ver = false;
  const sin = await svc.getDashboard({ role: 'vigilante', complex: 'Villa', username: 'vigi', year: anio });
  assert.ok(sin.usuarios.every((u) => u.estado === undefined && u.paymentStatus === undefined), 'sin permiso no ve el estado');
});
