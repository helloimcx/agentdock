import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { PgCoreHttpPilot, type PgHttpOptions } from './pg-core-http-pilot.js';
import { validateBody } from './request-validation.js';

async function readOptions(path: string): Promise<PgHttpOptions> {
  if (!isAbsolute(path)) throw Error('Use an absolute private configuration path.');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 32768 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
    throw Error('Invalid private configuration file.');
  const options = validateBody<PgHttpOptions>(JSON.parse(await readFile(path, 'utf8')), {
    coreFile: { kind: 'string', required: true },
    durableFile: { kind: 'string', required: true },
    userDataPath: { kind: 'string', required: true },
    token: { kind: 'string', required: true },
    port: 'number',
    enableSchedulePilot: 'boolean',
    enableChannelPilot: 'boolean',
    enableMonitorPilot: 'boolean',
    config: {
      kind: 'object',
      fields: {
        workspaceId: { kind: 'string', required: true },
        agentType: { kind: 'string', required: true },
        command: 'string',
        args: { kind: 'array', required: true, elementKind: 'string' },
        workDir: { kind: 'string', required: true },
        model: { kind: 'string', required: true },
        env: { kind: 'object', required: true },
      },
    },
    identity: {
      kind: 'object',
      fields: {
        workspaceId: { kind: 'string', required: true },
        keyFile: { kind: 'string', required: true },
      },
    },
    recover: { kind: 'array', elementKind: 'object' },
  });
  await validatePaths(options, path);
  return { ...options, privateStartupFile: path };
}
async function validatePaths(options: PgHttpOptions, path: string) {
  if (![options.coreFile, options.durableFile, options.userDataPath].every(isAbsolute))
    throw Error('Require absolute paths.');
  if (
    options.port !== undefined &&
    (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
  )
    throw Error('Invalid loopback port.');
  if (Boolean(options.config) === Boolean(options.identity))
    throw Error('Select exactly one config or identity.');
  if (options.config) {
    if (!isAbsolute(options.config.workDir)) throw Error('Require absolute workspace.');
    const workspace = await realpath(options.config.workDir);
    const location = relative(workspace, await realpath(path));
    if (location !== '..' && !location.startsWith('../') && !isAbsolute(location))
      throw Error('Private configuration must be outside agent workspace.');
  } else if (!isAbsolute(options.identity!.keyFile)) throw Error('Require absolute key file.');
}
async function main() {
  const options = await readOptions(process.argv[2] || '');
  const server = await PgCoreHttpPilot.start(options);
  process.stdout.write(server.baseUrl + '\n');
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(1), 10000).unref();
    void server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
// No raw connection/provider errors or command-line secret echo.
void main().catch(() => {
  process.stderr.write('PG HTTP pilot startup failed; verify private configuration and isolated storage.\n');
  process.exitCode = 1;
});
