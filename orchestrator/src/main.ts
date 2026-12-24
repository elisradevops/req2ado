import './tracing';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { llmRequestLog } from './common/llm-request-log.middleware';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // The orchestrator is always reached through one proxy (nginx: same pod in k8s, the frontend container in compose), which appends the
  // client's address to X-Forwarded-For. Trusting exactly that many hops makes req.ip the address the proxy saw, so the login rate limit
  // counts per client instead of all users as one; a client cannot spoof it by sending its own header. TRUST_PROXY_HOPS=0 for a direct run.
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  app.set('trust proxy', Number.isInteger(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 1);
  // Express's default json() body limit is 100kb -- POST /llm/vision sends a
  // base64-encoded embedded image (observed live: up to ~900kb base64 for a
  // real customer docx's largest diagram), which silently failed every such
  // call with 413 Payload Too Large, swallowed by ingestion's per-figure
  // try/except with (until now) no logging -- looked exactly like a vision
  // model/capability problem but was this limit. 10mb covers realistic
  // embedded-image sizes with headroom; this route is bearer-guarded
  // service-to-service traffic, not public-facing.
  // Before the body parser: a model-proxy request refused there (a body cut off mid-send) is logged too (common/llm-request-log.middleware.ts).
  app.use(llmRequestLog());
  app.useBodyParser('json', { limit: '10mb' });
  // Previously no SIGTERM/SIGINT handling at all -- a k8s pod termination
  // (rolling update, scale-down, node drain) killed the process immediately,
  // mid in-flight request, with no chance to finish or clean up. Nest's
  // built-in shutdown hooks stop accepting new connections and run every
  // module's onModuleDestroy/beforeApplicationShutdown lifecycle hook on
  // SIGTERM/SIGINT before the process actually exits.
  app.enableShutdownHooks();
  app.useGlobalFilters(new HttpExceptionFilter());
  // Multi-origin CORS allowlist (comma-separated, e.g. dev Vite origin or on-prem
  // Azure DevOps Server origins hosting the VSIX extension iframe). Unset in
  // same-origin standalone production behind nginx so CORS stays closed by default.
  const corsOrigins = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.use(
    helmet(
      corsOrigins.length > 0
        ? { crossOriginResourcePolicy: { policy: 'cross-origin' } }
        : undefined,
    ),
  );
  // Session cookie (AuthGuard, auth.controller.ts) is read via
  // req.cookies -- must run before any guard/route handler.
  app.use(cookieParser());
  // ChatGateway (modules/chat) needs a raw `ws` WebSocket adapter -- Nest's
  // default platform (socket.io) is a different wire protocol the frontend's
  // chat client doesn't speak.
  app.useWebSocketAdapter(new WsAdapter(app));
  if (corsOrigins.length > 0) {
    app.enableCors({
      origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Ado-Access-Token'],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });
  }
  // Backstop: Node 22 exits with code 1 on any unhandled rejection, and with
  // a single `Recreate` replica that kills in-flight jobs for every user.
  // Known sources are caught at their call sites; this only covers a future
  // one nobody has guarded yet.
  process.on('unhandledRejection', (reason) => {
    // eslint-disable-next-line no-console -- no structured logger in this module yet
    console.error('Unhandled promise rejection (process kept alive):', reason);
  });
  const port = process.env.PORT ?? 3001;
  await app.listen(port);

  // Backstop: if some future provider ever adds its own un-closed handle
  // (a raw socket/timer not wired into a lifecycle hook), don't let a k8s
  // termination hang indefinitely waiting for a graceful exit that never
  // comes -- force-exit 10s after the signal regardless. .unref() so this
  // timer itself never keeps the process alive during a NORMAL graceful
  // exit (once every real handle actually closes).
  const forceExitAfterShutdown = (): void => {
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
  };
  process.on('SIGTERM', forceExitAfterShutdown);
  process.on('SIGINT', forceExitAfterShutdown);
}

void bootstrap();
