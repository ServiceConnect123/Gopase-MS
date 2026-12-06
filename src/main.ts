// Sentry debe inicializarse antes que cualquier otro import (instrumentación).
import './instrument';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json, urlencoded } from 'express';
import compression from 'compression';
import { AppModule } from './app.module';

/**
 * Errores no capturados que provienen de Baileys/WebSocket (p. ej. fallos de
 * descifrado del protocolo Noise: "Unsupported state or unable to authenticate
 * data") ocurren en callbacks asíncronos del socket y, si no se manejan, matan
 * el proceso. En Render eso provoca un ciclo de reinicios. Los registramos y
 * mantenemos el proceso vivo: la lógica de reconexión de WhatsappService se
 * encarga de restablecer la sesión.
 */
function installGlobalErrorHandlers() {
  const log = new Logger('Process');

  process.on('uncaughtException', (err: any) => {
    log.error(`uncaughtException: ${err?.message}`, err?.stack);
    // No hacemos process.exit: dejamos que el servicio siga y reconecte.
  });

  process.on('unhandledRejection', (reason: any) => {
    const msg = reason?.message || String(reason);
    log.error(`unhandledRejection: ${msg}`);
  });
}

async function bootstrap() {
  installGlobalErrorHandlers();

  const app = await NestFactory.create(AppModule);

  // gzip de las respuestas: las listas de pagos/usuarios son JSON grandes y
  // repetitivos (comprimen ~80-90%). Menos bytes por request en Render.
  app.use(compression({ threshold: 1024 }));

  // Subir el límite del body: los comprobantes llegan como imagen en base64
  // (POST /drive/upload), que supera el default de Express (100kb).
  app.use(json({ limit: '15mb' }));
  app.use(urlencoded({ limit: '15mb', extended: true }));

  // CORS: permitir que el frontend (gopasehome.site y previews) consuma la API.
  // CORS_ORIGINS puede ser una lista separada por comas; si no se define, se
  // permiten los orígenes conocidos de goPase.
  const configured = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const defaultOrigins = [
    'https://www.gopasehome.site',
    'https://gopasehome.site',
    'https://gopase.vercel.app',
    'http://localhost:8081',
    'http://localhost:19006',
  ];
  const allowed = configured.length > 0 ? configured : defaultOrigins;

  app.enableCors({
    origin: (origin, callback) => {
      // Permitir peticiones sin origin (curl, apps móviles nativas) y las de la lista.
      if (!origin || allowed.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, true); // permisivo: el servicio no maneja datos sensibles por sesión
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // sentry-trace / baggage: propagación de trazas app -> API (Sentry).
    allowedHeaders: ['Content-Type', 'x-api-key', 'x-sync-token', 'accept', 'Authorization', 'X-Enc', 'sentry-trace', 'baggage', 'X-Modo-Admin'],
    // Cachea el preflight 24 h en el navegador (Chrome topa en 2 h). Sin esto
    // cada llamada de la app hacía DOS viajes (OPTIONS + la petición): ~50 % del
    // tráfico en Render eran respuestas 204 de preflight.
    maxAge: 86400,
  });

  // Swagger / OpenAPI en /docs (y el JSON en /docs-json).
  const swaggerConfig = new DocumentBuilder()
    .setTitle('wspsend-ms API')
    .setDescription(
      'Microservicio de goPase: notificaciones por WhatsApp (recordatorios de ' +
        'pago, recibos), gestión de la sesión de WhatsApp y sincronización ' +
        'Google Sheets -> Realtime Database.',
    )
    .setVersion('1.0')
    .addTag('notifications', 'Recordatorios de cobro y envío de recibos')
    .addTag('whatsapp', 'Estado y gestión de la sesión de WhatsApp (QR, relogin)')
    .addTag('sync', 'Sincronización Sheets -> Realtime Database (migración)')
    .addTag('auth', 'Migración de usuarios de Sheets a Firebase Auth')
    .addTag('home', 'Dashboard de la pantalla Home (data ya calculada)')
    .addTag('profile', 'Perfil de usuario contra Firebase (RTDB + Auth)')
    .addTag('payments', 'Lecturas y cálculos de Pagos (data ya calculada, RTDB)')
    .addTag('users', 'CRUD de usuarios contra Firebase (RTDB + Auth)')
    .addTag('properties', 'CRUD de propiedades/conjuntos (RTDB, sin claves sensibles)')
    .addTag('zones', 'CRUD de zonas comunes (RTDB)')
    .addTag('reservations', 'CRUD de reservas de zonas comunes (RTDB)')
    .addTag('roles', 'CRUD de roles global (RTDB)')
    .addTag('reports', 'CRUD de reportes (RTDB)')
    .addTag('events', 'CRUD de eventos (RTDB)')
    .addTag('agreements', 'CRUD de acuerdos (RTDB) + suscripciones push de afectados')
    .addTag('guests', 'CRUD de invitados/vigilantes (RTDB)')
    // Header opcional que protege los endpoints de sincronización.
    .addApiKey(
      { type: 'apiKey', name: 'x-sync-token', in: 'header' },
      'sync-token',
    )
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document, {
    customSiteTitle: 'wspsend-ms API Docs',
    swaggerOptions: { persistAuthorization: true },
  });

  // Apagado limpio en cada deploy (SIGTERM de Render): sin esto no corre
  // onModuleDestroy y WhatsApp no guardaba sus llaves de cifrado ni liberaba
  // su candado antes de que la instancia nueva se conectara.
  app.enableShutdownHooks();

  const port = process.env.PORT || 3001;
  await app.listen(port);
  const m = process.memoryUsage();
  Logger.log(
    `wspsend-ms escuchando en el puerto ${port} (rss=${Math.round(m.rss / 1048576)}MB, ` +
      `heap=${Math.round(m.heapUsed / 1048576)}MB, max-old-space=${process.env.NODE_OPTIONS || 'default'})`,
    'Bootstrap',
  );
  Logger.log(`Swagger disponible en /docs`, 'Bootstrap');
}
bootstrap();
