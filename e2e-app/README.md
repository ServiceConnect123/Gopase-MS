# Pruebas e2e de la app (copia temporal)

Copia de `e2e/` del repositorio de la app (wilmerhernandez/gopase). Vive aquí mientras
GitHub Actions no arranca en ese repositorio; cuando vuelva, se corren desde allá y esta
carpeta se borra.

Corren contra QA (https://qa.gopasehome.site):
- al terminar cada despliegue del backend en QA (job `e2e` de `deploy.yml`),
- y cada noche a las 2:17 a. m. de Bogotá (`e2e-app.yml`, activo cuando esté en `main`).

Protección de Vercel: secreto `VERCEL_BYPASS` (clave «Protection Bypass for Automation» del proyecto en Vercel).

Credenciales: secretos del repositorio `QA_PROPIETARIO_USUARIO/CLAVE`,
`QA_VIGILANTE_USUARIO/CLAVE`, `QA_CONTADOR_USUARIO/CLAVE`. Sin ellos solo corren las públicas.
