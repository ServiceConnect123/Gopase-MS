// Cambiar la propia contraseña pide la actual (OBS-44).
// Ejecutar: npm run test:wsp (compila y corre con el runner nativo de Node).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const { exigeClaveActual } = require(path.join(dist, 'auth/clave-actual.rules.js'));

test('el propio usuario debe escribir la contraseña actual', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: 'qapropietariouno', objetivo: 'qapropietariouno', mustChangePassword: false, newPassword: 'Nueva#2026' }),
    true,
  );
});

test('no distingue mayúsculas ni espacios en el usuario', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: 'QAPropietarioUno', objetivo: ' qapropietariouno ', mustChangePassword: false, newPassword: 'Nueva#2026' }),
    true,
  );
});

test('con clave temporal (primer ingreso) no se pide', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: 'qainquilino', objetivo: 'qainquilino', mustChangePassword: true, newPassword: 'Nueva#2026' }),
    false,
  );
});

test('el admin que cambia la clave de otro usuario no necesita la de ese usuario', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: 'qaadminpruebas', objetivo: 'qapropietariouno', mustChangePassword: false, newPassword: 'Nueva#2026' }),
    false,
  );
});

test('sin nueva contraseña (solo datos del perfil) no se pide', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: 'qapropietariouno', objetivo: 'qapropietariouno', mustChangePassword: false }),
    false,
  );
});

test('sin usuario en el request (guard apagado) no se pide', () => {
  assert.strictEqual(
    exigeClaveActual({ actorUid: '', objetivo: 'qapropietariouno', mustChangePassword: false, newPassword: 'Nueva#2026' }),
    false,
  );
});
