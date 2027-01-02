import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, mkdir, writeFile } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import { PiDurableHost } from '../../agents/pi-durable/host.js';
import type { DurableConfig } from '../../agents/pi-durable/protocol.js';
import { PgExecutionStore, type PgClaim } from './execution-store.js';
import { readCorePgConfig } from './core-config.js';
import { checkManagedBoundary } from './identity-store.js';
export function pilotBoundary(config: DurableConfig) {
  return createHash('sha256').update(canonicalSubmissionJson(config)).digest('hex');
}
function contains(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}
interface PilotOptions {
  coreFile: string;
  durableFile: string;
  userDataPath: string;
}
async function validateStoragePair(options: PilotOptions) {
  const core = await readCorePgConfig(options.coreFile);
  const st = await lstat(options.durableFile);
  if (!st.isFile() || st.size > 8192 || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())
    throw Error('Invalid Durable private configuration.');
  let durable: Record<string, unknown>;
  try {
    durable = JSON.parse(await readFile(options.durableFile, 'utf8')) as Record<string, unknown>;
  } catch {
    throw Error('Invalid Durable private configuration.');
  }
  if (
    typeof durable.schema !== 'string' ||
    !/^durable_[a-z0-9_]+$/.test(durable.schema) ||
    durable.database !== core.pool.database ||
    durable.host !== core.pool.host ||
    durable.port !== core.pool.port ||
    durable.user === core.pool.user ||
    durable.schema === core.schema
  )
    throw Error('Pilot requires separate Core and Durable roles/schemas on the same local PG database.');
  return createHash('sha256')
    .update(
      JSON.stringify({
        host: core.pool.host,
        port: core.pool.port,
        database: core.pool.database,
        core: core.schema,
        durable: durable.schema,
      }),
    )
    .digest('hex');
}
async function bindStoragePair(options: PilotOptions, identity: string) {
  await mkdir(options.userDataPath, { recursive: true });
  const marker = join(options.userDataPath, 'core-pg-pilot.identity');
  try {
    await writeFile(marker, identity + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
      (await readFile(marker, 'utf8')).trim() !== identity
    )
      throw Error('Pilot storage pair changed; explicit migration required.');
  }
}
/** Internal isolated execution entry point; not registered as a production daemon route. */
export class PgPiExecutionPilot {
  private worked = false;
  private active = new Map<string, PgClaim>();
  private constructor(
    readonly store: PgExecutionStore,
    private readonly host: PiDurableHost,
    private readonly options: PilotOptions,
  ) {}
  static async open(options: PilotOptions) {
    await bindStoragePair(options, await validateStoragePair(options));
    const store = await PgExecutionStore.open(options.coreFile);
    let pilot: PgPiExecutionPilot;
    const host = new PiDurableHost({
      userDataPath: options.userDataPath,
      postgresConfigFile: options.durableFile,
      onWriteRequest: (request) => {
        void host
          .resolveWrite(request.requestId, {
            ok: false,
            error: 'File writes are not enabled in this pilot.',
          })
          .catch(() => {});
      },
      onView: (view) => {
        const claim = pilot?.active.get(view.threadId);
        if (claim && view.coreSubmissionId === claim.submission.id && view.partial)
          void store.savePartial(claim, view.partial.slice(0, 65536)).catch(() => {});
      },
    });
    try {
      await host.start();
      pilot = new PgPiExecutionPilot(store, host, options);
      return pilot;
    } catch (error) {
      await host.close();
      await store.close();
      throw error;
    }
  }
  async close() {
    await this.host.close();
    await this.store.close();
  }
  async createThread(workspaceId: string, title: string) {
    return this.store.createThread(workspaceId, title);
  }
  async validateRuntimeBoundary(config: DurableConfig) {
    if (
      config.agentType !== 'pi-durable' ||
      config.sandbox?.enabled ||
      config.memoryProvider?.type === 'mcp' ||
      config.mcpServers?.some((s) => s.enabled !== false)
    )
      throw Error('Business PG pilot permits text/read only native execution.');
    await this.store.transaction((c) => checkManagedBoundary(c, config), 'snapshot');
    const workspace = await realpath(config.workDir);
    for (const file of [this.options.coreFile, this.options.durableFile])
      if (contains(workspace, await realpath(file)))
        throw Error('Database configuration must be outside the workspace.');
  }
  private async validateConfig(threadId: string, config: DurableConfig) {
    await this.validateRuntimeBoundary(config);
    const snapshot = await this.store.snapshot(threadId, 1);
    if (snapshot.thread.workspace_id !== config.workspaceId) throw Error('Workspace binding mismatch.');
  }
  /** Explicit only after open() has acquired the original durable schema owner lock, before this instance starts execution. */
  async recoverExpired(submissionId: string, threadId: string, config: DurableConfig) {
    if (this.worked || this.active.size) throw Error('Recovery requires a fresh pilot owner.');
    await this.validateConfig(threadId, config);
    return this.store.requeueExpiredDurable(submissionId, pilotBoundary(config), threadId);
  }
  async admit(threadId: string, requestId: string, prompt: string, config: DurableConfig) {
    await this.validateConfig(threadId, config);
    return this.store.admit({
      threadId,
      requestId,
      prompt,
      boundaryFingerprint: pilotBoundary(config),
    });
  }
  async run(threadId: string, requestId: string, prompt: string, config: DurableConfig) {
    const admitted = await this.admit(threadId, requestId, prompt, config);
    if (admitted.submission.status === 'completed')
      return {
        submissionId: admitted.submission.id,
        runId: admitted.submission.runId,
        deduplicated: true,
        answer: (await this.store.finalByRun(admitted.submission.runId))?.content,
      };
    const claim = await this.store.claim(admitted.submission.id);
    if (!claim)
      return {
        submissionId: admitted.submission.id,
        runId: admitted.submission.runId,
        deduplicated: admitted.deduplicated,
        pending: true,
      };
    this.worked = true;
    this.active.set(threadId, claim);
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      void this.store.renew(claim).catch(() => {
        leaseLost = true;
      });
    }, 8000);
    heartbeat.unref();
    try {
      const result = await this.host.submit({
        threadId,
        coreSubmissionId: claim.submission.id,
        coreRunId: claim.submission.runId,
        prompt,
        config,
      });
      if (leaseLost || result.status !== 'done' || !result.answer.trim())
        throw Error('Pilot execution not confirmed.');
      await this.store.complete(claim, result.answer, undefined, result.metering);
      return {
        submissionId: claim.submission.id,
        runId: claim.submission.runId,
        deduplicated: admitted.deduplicated,
        answer: result.answer,
        conversationId: result.conversationId,
      };
    } catch (error) {
      await this.store.markUncertain(claim).catch(() => {});
      throw error;
    } finally {
      clearInterval(heartbeat);
      this.active.delete(threadId);
    }
  }
}
