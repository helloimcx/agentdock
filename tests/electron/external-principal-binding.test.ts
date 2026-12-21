import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DesktopConnectConfig } from '@cc/superai-contracts';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/store/local-core-acp-store.js';
import {
  ExternalPrincipalError,
  ExternalService,
} from '../../apps/daemon/src/runtime/external-service.js';

const PRINCIPAL_A = 'principal:external-a';
const PRINCIPAL_B = 'principal:external-b';
const PROJECT_ID = 'project-external-9c4e';
const RUN_ID = 'run:agentdock::8d9e7f10-2a3b-4c5d-8e6f-7a8b9c0d1e2f:1790900000000';

function createHarness() {
  const userDataPath = mkdtempSync(join(tmpdir(), 'external-principal-'));
  const store = new LocalCoreAcpStore(userDataPath);
  store.upsertModelProvider({
    id: 'provider-default',
    name: 'Default Provider',
    base_url: 'https://default.ai/v1',
    api_key: 'provider-key',
  });
  const workspaceRouter = {
    async createThread(workspaceId: string, title: string) {
      return store.createThread(workspaceId, title);
    },
    async getThread(threadId: string, options?: { limit?: number }) {
      return store.getThread(threadId, [], options);
    },
    async listAssistantRunMessagesSince(
      threadId: string,
      sinceIso: string,
      options?: { includeToolCall?: boolean },
    ) {
      return store.listAssistantRunMessagesSince(threadId, sinceIso, options);
    },
    getThreadSessionKey(threadId: string) {
      return `localcore-acp:workspace::${threadId}`;
    },
    async sendThreadMessage(threadId: string) {
      store.updateRun(RUN_ID, threadId, 'queued');
      store.createAgentTask({
        workspaceId: 'external-workspace',
        deviceId: 'external',
        runtimeId: 'pi',
        threadId,
        runId: RUN_ID,
        title: 'External run',
        prompt: 'Run external task',
        status: 'queued',
      });
      return { runId: RUN_ID };
    },
  };
  const service = new ExternalService(
    store,
    workspaceRouter as never,
    {
      readRuntimeConfig: async () => store.readRuntimeConfig(),
      saveRuntimeConfig: async (config: DesktopConnectConfig) => store.saveRuntimeConfig(config),
    },
    userDataPath,
  );
  return {
    store,
    service,
    async close() {
      store.close();
      rmSync(userDataPath, { recursive: true, force: true });
    },
  };
}

async function withHarness(run: (harness: Awaited<ReturnType<typeof createHarness>>) => Promise<void>) {
  const harness = createHarness();
  try {
    await run(harness);
  } finally {
    await harness.close();
  }
}

test('untrusted user_id is rejected and projects are scoped to the authenticated principal', async () => {
  await withHarness(async ({ service }) => {
    await assert.rejects(
      service.ensureProject(
        { user_id: 'alice', external_project_id: PROJECT_ID },
        { principalId: PRINCIPAL_A },
      ),
      (error: unknown) => {
        assert.ok(error instanceof ExternalPrincipalError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'external_user_id_not_trusted');
        return true;
      },
    );

    const projectA = await service.ensureProject(
      { external_project_id: PROJECT_ID },
      { principalId: PRINCIPAL_A },
    );
    assert.equal(projectA.principalId, PRINCIPAL_A);
    assert.equal(projectA.userId, PRINCIPAL_A);

    const projectB = await service.ensureProject(
      { external_project_id: PROJECT_ID },
      { principalId: PRINCIPAL_B },
    );
    assert.equal(projectB.principalId, PRINCIPAL_B);
    assert.equal(projectB.userId, PRINCIPAL_B);
    assert.notEqual(projectB.workspaceId, projectA.workspaceId);
    assert.notEqual(projectB.workspacePath, projectA.workspacePath);
  });
});

test('external run status and snapshot reads reject a different authenticated principal', async () => {
  await withHarness(async ({ service }) => {
    const contextA = { principalId: PRINCIPAL_A };
    const contextB = { principalId: PRINCIPAL_B };
    const created = await service.createRun(
      { external_project_id: PROJECT_ID, prompt: 'Run external task' },
      contextA,
    );
    assert.equal(created.run_id, RUN_ID);
    assert.equal(created.project.principalId, PRINCIPAL_A);

    assert.equal((await service.getRunStatus(RUN_ID, contextA))?.runId, RUN_ID);
    assert.equal((await service.getRunSnapshot(RUN_ID, contextA)).runId, RUN_ID);

    for (const read of [
      () => service.getRunStatus(RUN_ID, contextB),
      () => service.getRunSnapshot(RUN_ID, contextB),
    ]) {
      await assert.rejects(read(), (error: unknown) => {
        assert.ok(error instanceof ExternalPrincipalError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'external_run_forbidden');
        return true;
      });
    }
  });
});

test('legacy user_id compatibility is explicit, persists ownership, and cannot be claimed by another principal', async () => {
  const previous = process.env.AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT;
  process.env.AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT = '1';
  try {
    await withHarness(async ({ service, store }) => {
      const contextA = { principalId: PRINCIPAL_A };
      const contextB = { principalId: PRINCIPAL_B };
      const legacyRequest = {
        user_id: 'legacy-alice',
        external_project_id: PROJECT_ID,
      };
      const created = await service.ensureProject(legacyRequest, contextA);
      assert.equal(created.userId, 'legacy-alice');
      assert.equal(created.principalId, PRINCIPAL_A);

      await assert.rejects(
        service.ensureProject(legacyRequest, contextB),
        (error: unknown) => {
          assert.ok(error instanceof ExternalPrincipalError);
          assert.equal(error.code, 'external_project_forbidden');
          return true;
        },
      );

      store.upsertExternalProject({
        userId: 'unowned-legacy',
        externalProjectId: PROJECT_ID,
        workspaceId: 'legacy-workspace',
        workspacePath: '/tmp/legacy-workspace',
        displayName: 'Legacy project',
        agentType: 'pi',
        providerId: 'provider-default',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      const claimed = await service.ensureProject(
        { user_id: 'unowned-legacy', external_project_id: PROJECT_ID },
        contextB,
      );
      assert.equal(claimed.principalId, PRINCIPAL_B);
    });
  } finally {
    if (previous === undefined) delete process.env.AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT;
    else process.env.AGENTDOCK_EXTERNAL_LEGACY_USER_ID_COMPAT = previous;
  }
});
