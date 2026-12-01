// Entorno real (QA vs Prod) para monitoreo, Sentry y enlaces públicos.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const dist = process.env.TEST_DIST || path.join(__dirname, '../dist');
const e = require(path.join(dist, 'common/app-env.js'));

test('la imagen de QA se etiqueta qa aunque falte AUDIT_ENV', () => {
  assert.strictEqual(e.auditEnv({ APP_ENV: 'qa', NODE_ENV: 'production' }), 'qa');
  assert.strictEqual(e.sentryEnv({ APP_ENV: 'qa', NODE_ENV: 'production' }), 'qa');
  assert.strictEqual(e.auditEnv({ APP_ENV: 'production' }), 'prod');
  assert.strictEqual(e.auditEnv({ APP_ENV: 'qa', AUDIT_ENV: 'PROD' }), 'prod', 'AUDIT_ENV explícito manda');
});

test('los enlaces de QA no apuntan a producción si falta FRONTEND_URL', () => {
  assert.strictEqual(e.frontendUrl(undefined, { APP_ENV: 'qa' }), 'https://qa.gopasehome.site');
  assert.strictEqual(e.frontendUrl(undefined, { APP_ENV: 'production' }), 'https://gopasehome.site');
  assert.strictEqual(e.frontendUrl('https://roles.gopasehome.site/', { APP_ENV: 'qa' }), 'https://roles.gopasehome.site');
});
