import process from 'node:process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { LocalCoreController } from './local-core-controller.js';
import { LocalAiCoreServer } from './server.js';
import { createLossyStdoutLineWriter, formatBridgeLogLine } from './bridge-stdout-log.js';
import { assertAuthConfigForHost, resolveAuthConfig } from './auth/auth-config.js';
import { redactSecretsInText } from '../security/secret-redaction.js';

async function main() {
  const userDataPath = process.env.AI_WORKSTATION_USER_DATA_DIR?.trim() || join(process.cwd(), '.agentdock-core');
  const host = process.env.AI_WORKSTATION_HOST?.trim() || '127.0.0.1';
  const authConfig = resolveAuthConfig();
  assertAuthConfigForHost(host, authConfig);
  if (authConfig.mode === 'required' && !authConfig.controlToken) {
    throw new Error(
      'AgentDock Daemon requires AGENTDOCK_API_TOKEN or AGENTDOCK_API_TOKEN_FILE. '
      + 'For isolated local development only, set AGENTDOCK_API_AUTH_MODE=off explicitly.',
    );
  }
  mkdirSync(userDataPath, { recursive: true });
  const controller = new LocalCoreController(userDataPath);
  const server = new LocalAiCoreServer({
    controller,
    channelService: controller.channelService,
    externalService: controller.externalService,
    butler: controller.butler,
    workspaceRouter: controller.workspaceRouter,
    knowledgeProvider: controller.knowledgeProvider,
    scheduledJobs: controller.scheduledJobs,
    automationMonitors: controller.automationMonitors,
    automations: controller.automations,
    decisionLogService: controller.decisionLogService,
    store: controller.store,
    runtimeDetection: controller.runtimeDetection,
    kernel: controller.kernel,
    errorReporter: controller.errorReporter,
  }, {
    host,
    auth: {
      mode: authConfig.mode,
      controlToken: authConfig.controlToken,
      externalToken: authConfig.externalToken,
      runTokenSecret: authConfig.runTokenSecret,
      allowedOrigins: [...authConfig.allowedOrigins],
      desktopMode: authConfig.desktopMode,
      sessionTtlMs: authConfig.sessionTtlMs,
      maxLoginAttempts: authConfig.maxLoginAttempts,
      loginWindowMs: authConfig.loginWindowMs,
    },
  });
  const writeDiagnosticLine = createLossyStdoutLineWriter();
  controller.on('logs', (line: string) => {
    if (!line) {
      return;
    }
    writeDiagnosticLine(() => `[local-ai-core] ${redactSecretsInText(line)}\n`);
  });
  controller.on('bridge', (event: unknown) => {
    writeDiagnosticLine(() => redactSecretsInText(formatBridgeLogLine(event)));
  });
  await server.start();
  await controller.init();
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Bounded shutdown: a hang in stop/close must not pin the process until
    // systemd gives up and SIGKILLs it, losing graceful-close side effects.
    setTimeout(() => process.exit(0), 10000).unref();
    process.stderr.write(`[local-ai-core] Received ${signal}; shutting down.\n`);
    void (async () => {
      try {
        await server.stop();
        await controller.close();
      } catch (error) {
        process.stderr.write(`[local-ai-core] Shutdown error: ${redactSecretsInText(error instanceof Error ? error.stack || error.message : String(error))}\n`);
      }
      process.exit(0);
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((error) => {
  const code = typeof error === 'object' && error ? (error as { code?: string }).code : '';
  if (code === 'EADDRINUSE') {
    process.stderr.write('[local-ai-core] Port 9831 is already in use; another Local AI Core process is listening.\n');
    process.exit(0);
    return;
  }
  process.stderr.write(`${redactSecretsInText(error instanceof Error ? error.stack || error.message : String(error))}\n`);
  process.exit(1);
});
