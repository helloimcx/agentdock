import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { parseLocalAiCoreRoute } from '../../apps/daemon/src/runtime/server-routes.js';
import { registerThreadHandlers } from '../../apps/daemon/src/runtime/handlers/thread-handler.js';

test('local core route parser separates runtime refresh and runtime detail routes', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/logs'), { name: 'logs.list' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/runtimes'), { name: 'runtimes.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/runtimes/refresh'), { name: 'runtimes.refresh' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/runtimes/codex'), {
    name: 'runtimes.detail',
    runtimeId: 'codex',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/runtimes/codex/refresh'), {
    name: 'runtimes.refresh-one',
    runtimeId: 'codex',
  });
});

test('local core route parser keeps scheduler job get, runs, and run distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/scheduler/jobs/job-abc'), {
    name: 'scheduler.job.get',
    jobId: 'job-abc',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/scheduler/jobs/job-abc/runs'), {
    name: 'scheduler.job.runs',
    jobId: 'job-abc',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/scheduler/jobs/job-abc/run'), {
    name: 'scheduler.job.run',
    jobId: 'job-abc',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/scheduler/jobs/job-abc/run'), null);
});

test('local core route parser keeps thread actions separate from generic thread routes', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/threads'), { name: 'threads.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/threads'), { name: 'threads.create' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/threads/workspace%2Fa%3A%3Athread%2F1'), {
    name: 'thread.get',
    threadId: 'workspace/a::thread/1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('PATCH', '/api/local/v1/threads/thread-1/knowledge-bases'), {
    name: 'thread.update-knowledge-bases',
    threadId: 'thread-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('PATCH', '/api/local/v1/threads/thread-1/mode'), {
    name: 'thread.update-mode',
    threadId: 'thread-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/threads/thread-1/messages'), {
    name: 'thread.messages.send',
    threadId: 'thread-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/threads/thread-1/actions'), {
    name: 'thread.actions.send',
    threadId: 'thread-1',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/threads/thread-1/messages'), null);
});

test('thread mode route handler persists normalized mode through workspace router', async () => {
  const calls: Array<{ threadId: string; mode: string }> = [];
  const map = new Map<string, any>();
  registerThreadHandlers(map, {
    setThreadMode: async (threadId: string, mode: string) => {
      calls.push({ threadId, mode });
      return {
        id: threadId,
        workspaceId: 'workspace-a',
        title: 'Thread',
        live: false,
        updatedAt: '2026-06-14T00:00:00.000Z',
        createdAt: '2026-06-14T00:00:00.000Z',
        historyCount: 0,
        excerpt: '',
        agentMode: 'bypassPermissions',
        messages: [],
        selectedKnowledgeBaseIds: [],
      };
    },
  } as any);

  const req = Readable.from([Buffer.from(JSON.stringify({ mode: 'bypassPermissions' }))]);
  const headers: Record<string, string> = {};
  let responseBody = '';
  const res = {
    statusCode: 0,
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
    end: (body: string) => {
      responseBody = body;
    },
  };

  await map.get('thread.update-mode')(
    { name: 'thread.update-mode', threadId: 'thread-1' },
    req,
    res,
    new URL('http://127.0.0.1/api/local/v1/threads/thread-1/mode'),
  );

  assert.deepEqual(calls, [{ threadId: 'thread-1', mode: 'bypassPermissions' }]);
  assert.equal(res.statusCode, 200);
  assert.equal(headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(JSON.parse(responseBody).data.agentMode, 'bypassPermissions');
});

test('local core route parser only accepts run interrupt action with POST', () => {
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/runs/run-1/interrupt'), {
    name: 'run.interrupt',
    runId: 'run-1',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/runs/run-1/interrupt'), null);
});

test('local core route parser keeps workspace state routes bounded to one id segment', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspaces'), { name: 'workspaces.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/workspaces/workspace%2Fone/streaming-probe'), {
    name: 'workspace.streaming-probe',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspace-registry/workspace%2Fone'), {
    name: 'workspace-registry.get',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspace-security/workspace%2Fone'), {
    name: 'workspace-security.get',
    workspaceId: 'workspace/one',
  });
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/workspace-registry'), null);
  assert.equal(parseLocalAiCoreRoute('PATCH', '/api/local/v1/workspace-registry/workspace%2Fone'), null);
  assert.equal(parseLocalAiCoreRoute('DELETE', '/api/local/v1/workspace-registry/workspace%2Fone'), null);
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/workspace-registry/workspace-1/extra'), null);
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/workspace-security/workspace-1'), null);
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/workspaces/workspace-1/streaming-probe'), null);
});

test('local core route parser handles shared model provider routes', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/providers'), { name: 'providers.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/providers'), { name: 'providers.create' });
  assert.deepEqual(parseLocalAiCoreRoute('PUT', '/api/local/v1/providers/deepseek'), {
    name: 'provider.update',
    providerId: 'deepseek',
  });
  assert.deepEqual(parseLocalAiCoreRoute('DELETE', '/api/local/v1/providers/deepseek'), {
    name: 'provider.delete',
    providerId: 'deepseek',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/providers/deepseek/extra'), null);
});

test('local core route parser handles external project and run routes', () => {
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/external/projects'), {
    name: 'external.project.ensure',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/external/runs'), {
    name: 'external.run.create',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/external/runs/run%2Fone/events'), {
    name: 'external.run.events',
    runId: 'run/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/external/runs/run%2Fone/snapshot'), {
    name: 'external.run.snapshot',
    runId: 'run/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/external/runs/run%2Fone/operations'), {
    name: 'external.run.operations.list',
    runId: 'run/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/external/runs/run%2Fone/reconciliation-cases'), {
    name: 'external.run.reconciliation.list',
    runId: 'run/one',
  });
  assert.deepEqual(
    parseLocalAiCoreRoute(
      'POST',
      '/api/local/v1/external/runs/run%2Fone/reconciliation-cases/reconciliation%2Fone/resolve',
    ),
    {
      name: 'external.run.reconciliation.resolve',
      runId: 'run/one',
      caseId: 'reconciliation/one',
    },
  );
  assert.deepEqual(
    parseLocalAiCoreRoute(
      'POST',
      '/api/local/v1/external/runs/run%2Fone/approvals/approval%2Fone/resolve',
    ),
    {
      name: 'external.run.approval.resolve',
      runId: 'run/one',
      approvalId: 'approval/one',
    },
  );
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/external/projects'), null);
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/external/runs/run-1/events'), null);
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/external/runs/run-1/operations/extra'), null);
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/external/runs/run-1/operations'), null);
});

test('local core route parser handles OpenAI-compatible chat completions route', () => {
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/openai/chat/completions'), {
    name: 'openai.chat.completions',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/openai/chat/completions'), null);
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/openai/completions'), null);
});

test('local core route parser keeps evidence, run evidence and sandbox operator routes bounded', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/evidence/workspace-versions'), {
    name: 'evidence.workspace-versions.list',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/evidence/artifacts'), {
    name: 'evidence.artifacts.create',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/evidence/artifacts/artifact%2Fone'), {
    name: 'evidence.artifact.get',
    artifactId: 'artifact/one',
  });
  assert.deepEqual(
    parseLocalAiCoreRoute('GET', '/api/local/v1/evidence/verifications/verification%2Fone/delivery-check'),
    {
      name: 'evidence.verification.delivery-check',
      verificationId: 'verification/one',
    },
  );
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/runs/run%2Fone/evidence'), {
    name: 'runs.evidence.get',
    runId: 'run/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/sandboxes'), {
    name: 'sandbox.resources.list',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/sandboxes/gc'), {
    name: 'sandbox.garbage-collect',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/sandboxes/sandbox%2Fone'), {
    name: 'sandbox.resource.get',
    resourceId: 'sandbox/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/sandboxes/sandbox%2Fone/reconcile'), {
    name: 'sandbox.resource.reconcile',
    resourceId: 'sandbox/one',
  });
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/evidence/artifacts/artifact%2Fone'), null);
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/sandboxes/sandbox%2Fone/extra'), null);
});

test('local core route parser keeps approval resolution separate from approval detail', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/approvals'), { name: 'approvals.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/approvals'), { name: 'approvals.create' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/approvals/approval-1'), {
    name: 'approval.get',
    approvalId: 'approval-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/approvals/approval-1/resolve'), {
    name: 'approval.resolve',
    approvalId: 'approval-1',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/approvals/approval-1/resolve'), null);
});

test('local core route parser keeps task collection and task detail routes distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/audit-events'), { name: 'audit-events.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/security/command-risk'), { name: 'security.command-risk.classify' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/tasks'), { name: 'tasks.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/tasks'), { name: 'tasks.create' });
  assert.deepEqual(parseLocalAiCoreRoute('PATCH', '/api/local/v1/tasks/task%2Fone'), {
    name: 'task.update',
    taskId: 'task/one',
  });
  assert.equal(parseLocalAiCoreRoute('DELETE', '/api/local/v1/tasks/task-1'), null);
});

test('local core route parser keeps knowledge collection and folder routes distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/sources'), { name: 'knowledge.sources.list' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/config'), { name: 'knowledge.config.read' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/knowledge/config'), { name: 'knowledge.config.update' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/folders'), { name: 'knowledge.folders.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/knowledge/folders'), { name: 'knowledge.folders.create' });
  assert.deepEqual(parseLocalAiCoreRoute('PATCH', '/api/local/v1/knowledge/folders/folder%2Fone'), {
    name: 'knowledge.folder.update',
    folderId: 'folder/one',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/folders/folder-1'), null);
});

test('local core route parser keeps knowledge base files and search routes distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/bases'), { name: 'knowledge.bases.list' });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/knowledge/bases'), { name: 'knowledge.bases.create' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/bases/base%2Fone'), {
    name: 'knowledge.base.get',
    knowledgeBaseId: 'base/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/knowledge/bases/base%2Fone/files'), {
    name: 'knowledge.base.files.list',
    knowledgeBaseId: 'base/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/knowledge/bases/base%2Fone/search'), {
    name: 'knowledge.base.search',
    knowledgeBaseId: 'base/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('DELETE', '/api/local/v1/knowledge/bases/base%2Fone/files/file%2Fone'), {
    name: 'knowledge.base.file.delete',
    knowledgeBaseId: 'base/one',
    fileId: 'file/one',
  });
  assert.equal(parseLocalAiCoreRoute('PATCH', '/api/local/v1/knowledge/bases/base-1/files'), null);
});

test('local core route parser recognizes capability, plugin, and event routes', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/capabilities'), { name: 'capabilities.read' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/capabilities/snapshot'), { name: 'capabilities.snapshot' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/plugins/diagnostics'), { name: 'plugins.diagnostics' });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/diagnostics/metrics'), { name: 'diagnostics.metrics' });
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/diagnostics/metrics'), null);
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/events'), { name: 'events.stream' });
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/events'), null);
});

test('local core route parser keeps platform read routes distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark'), {
    name: 'platform.gateways.list',
    platform: 'lark',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark/pairings'), {
    name: 'platform.pairings.list',
    platform: 'lark',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark/users'), {
    name: 'platform.users.list',
    platform: 'lark',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark/workspace%2Fone'), {
    name: 'platform.gateway.get',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark/workspace%2Fone/qrcode/status'), {
    name: 'platform.qrcode.status',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.equal(parseLocalAiCoreRoute('GET', '/api/local/v1/platforms/lark/workspace-1/qrcode'), null);
});

test('local core route parser keeps platform write routes distinct', () => {
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/pairings/approve'), {
    name: 'platform.pairing.approve',
    platform: 'lark',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/pairings/reject'), {
    name: 'platform.pairing.reject',
    platform: 'lark',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/workspace%2Fone/test'), {
    name: 'platform.gateway.test',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/workspace%2Fone/files'), {
    name: 'platform.file.send',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/workspace%2Fone/messages'), {
    name: 'platform.message.send',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/workspace%2Fone/qrcode'), {
    name: 'platform.qrcode.create',
    platform: 'lark',
    workspaceId: 'workspace/one',
  });
  assert.equal(parseLocalAiCoreRoute('POST', '/api/local/v1/platforms/lark/pairings/qrcode'), null);
});

test('local core route parser handles thread handoffs and workspace memory routes', () => {
  // Thread handoffs
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/threads/thread-1/handoffs'), {
    name: 'thread.handoffs.list',
    threadId: 'thread-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/threads/thread-1/handoffs/pending'), {
    name: 'thread.handoffs.pending',
    threadId: 'thread-1',
  });

  // Workspace memory
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspaces/ws-1/memory/pages'), {
    name: 'workspace.memory.pages.list',
    workspaceId: 'ws-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/workspaces/ws-1/memory/pages'), {
    name: 'workspace.memory.pages.write',
    workspaceId: 'ws-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspaces/ws-1/memory/pages/decisions/use-fts5'), {
    name: 'workspace.memory.pages.get',
    workspaceId: 'ws-1',
    category: 'decisions',
    slug: 'use-fts5',
  });
  assert.deepEqual(parseLocalAiCoreRoute('DELETE', '/api/local/v1/workspaces/ws-1/memory/pages/decisions/use-fts5'), {
    name: 'workspace.memory.pages.delete',
    workspaceId: 'ws-1',
    category: 'decisions',
    slug: 'use-fts5',
  });
  assert.deepEqual(parseLocalAiCoreRoute('GET', '/api/local/v1/workspaces/ws-1/memory/query'), {
    name: 'workspace.memory.query',
    workspaceId: 'ws-1',
  });
  assert.deepEqual(parseLocalAiCoreRoute('POST', '/api/local/v1/workspaces/ws-1/memory/sync'), {
    name: 'workspace.memory.sync',
    workspaceId: 'ws-1',
  });
});

