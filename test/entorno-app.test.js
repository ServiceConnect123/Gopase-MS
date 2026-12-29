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

test('QA no borra registros de monitoreo de otro entorno (OBS-42)', () => {
  const qa = { APP_ENV: 'qa', NODE_ENV: 'production' };
  assert.deepStrictEqual(e.ambienteBorrableAuditoria(undefined, qa), { permitido: true, ambiente: 'qa' }, 'sin filtro: solo lo de QA');
  assert.deepStrictEqual(e.ambienteBorrableAuditoria('QA', qa), { permitido: true, ambiente: 'qa' });
  assert.strictEqual(e.ambienteBorrableAuditoria('prod', qa).permitido, false);
  assert.strictEqual(e.ambienteBorrableAuditoria(undefined, { APP_ENV: 'qa', AUDIT_ENV: 'prod' }).permitido, false, 'QA mal etiquetado como prod no borra nada');
  assert.deepStrictEqual(e.ambienteBorrableAuditoria(undefined, { APP_ENV: 'production' }), { permitido: true, ambiente: undefined }, 'producción borra todos');
  assert.deepStrictEqual(e.ambienteBorrableAuditoria('qa', { APP_ENV: 'production' }), { permitido: true, ambiente: 'qa' });
});

test('leer, borrar y ver sesiones del monitoreo exige superAdmin (OBS-42)', () => {
  const { AuditController } = require(path.join(dist, 'activity-audit/integrations/nest/audit.controller.js'));
  const { SuperAdminGuard } = require(path.join(dist, 'activity-audit/integrations/nest/super-admin.guard.js'));
  for (const m of ['listActivity', 'clearActivity', 'deleteActivity', 'listSessions', 'getSessions']) {
    const guards = Reflect.getMetadata('__guards__', AuditController.prototype[m]) || [];
    assert.ok(guards.includes(SuperAdminGuard), `${m} sin SuperAdminGuard`);
  }
});
