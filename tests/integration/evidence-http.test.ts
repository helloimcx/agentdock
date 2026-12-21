import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';

const TOKEN = 'evidence-http-control-token';
const WORKSPACE_ID = 'workspace:evidence-http::11111111-1111-4111-8111-111111111111';
const OTHER_WORKSPACE_ID = 'workspace:evidence-http::22222222-2222-4222-8222-222222222222';

function jsonRequest(method: string, body?: unknown, token = TOKEN): RequestInit {
  return {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

test('evidence HTTP routes authenticate, bind runs and expose bounded redacted previews', async () => {
  const userDataPath = mkdtempSync(join(tmpdir(), 'evidence-http-'));
  const workspaceRoot = join(userDataPath, 'workspace');
  const otherWorkspaceRoot = join(userDataPath, 'other-workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(otherWorkspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'app.txt'), 'evidence-http-workspace');
  const store = new LocalCoreAcpStore(userDataPath, {
    evidencePolicy: { maxArtifactBytes: 2048, maxPreviewBytes: 96 },
  });
  store.upsertWorkspaceRegistryEntry({
    workspaceId: WORKSPACE_ID,
    displayName: 'Evidence HTTP',
    path: workspaceRoot,
    deviceId: 'device:agentdock::33333333-3333-4333-8333-333333333333',
  });
  store.upsertWorkspaceRegistryEntry({
    workspaceId: OTHER_WORKSPACE_ID,
    displayName: 'Other Evidence HTTP',
    path: otherWorkspaceRoot,
    deviceId: 'device:agentdock::44444444-4444-4444-8444-444444444444',
  });
  const thread = store.createThread(WORKSPACE_ID, 'Evidence thread', 'localcore-acp');
  const runId = `run:agentdock::${randomUUID()}:${Date.now()}`;
  store.updateRun(runId, thread.id, 'completed');
  const server = new LocalAiCoreServer({
    controller: {
      getRuntimeStatus: async () => ({}),
      getLogEntries: () => [],
      on: () => {},
      emit: () => {},
    },
    store,
    workspaceRouter: {},
    externalService: {},
    scheduledJobs: {},
    automationMonitors: {},
    knowledgeProvider: {},
    runtimeDetection: {},
    channelService: {},
    standardsService: {},
  } as never, {
    port: 0,
    auth: { mode: 'required', controlToken: TOKEN },
  });
  await server.start();
  const address = (server as unknown as { server: { address(): { port: number } } }).server.address();
  const base = `http://127.0.0.1:${address.port}/api/local/v1`;
  try {
    const denied = await fetch(
      `${base}/evidence/workspace-versions?workspace_id=${encodeURIComponent(WORKSPACE_ID)}`,
      jsonRequest('GET', undefined, ''),
    );
    assert.equal(denied.status, 401);

    const versionResponse = await fetch(`${base}/evidence/workspace-versions`, jsonRequest('POST', {
      workspace_id: WORKSPACE_ID,
      source: 'http-test',
      run_id: runId,
      thread_id: thread.id,
    }));
    assert.equal(versionResponse.status, 200);
    const version = (await versionResponse.json()).data;
    assert.equal(version.workspaceId, WORKSPACE_ID);
    assert.equal(version.runId, runId);
    assert.match(version.manifestDigest, /^[a-f0-9]{64}$/);

    const crossWorkspace = await fetch(`${base}/evidence/workspace-versions`, jsonRequest('POST', {
      workspace_id: OTHER_WORKSPACE_ID,
      source: 'http-test',
      run_id: runId,
      thread_id: thread.id,
    }));
    assert.equal(crossWorkspace.status, 400);

    const secret = `sk-${'c'.repeat(24)}`;
    const content = `evidence output ${secret}`;
    const artifactResponse = await fetch(`${base}/evidence/artifacts`, jsonRequest('POST', {
      workspace_id: WORKSPACE_ID,
      workspace_version_id: version.id,
      run_id: runId,
      thread_id: thread.id,
      source: 'trusted-http-producer',
      original_name: 'result.txt',
      media_type: 'text/plain',
      content_base64: Buffer.from(content).toString('base64'),
    }));
    assert.equal(artifactResponse.status, 200);
    const artifact = (await artifactResponse.json()).data.artifact;
    assert.equal(artifact.sha256, createHash('sha256').update(content).digest('hex'));

    const verificationResponse = await fetch(`${base}/evidence/verifications`, jsonRequest('POST', {
      workspace_id: WORKSPACE_ID,
      workspace_version_id: version.id,
      run_id: runId,
      thread_id: thread.id,
      kind: 'test',
      tool_name: 'node:test',
      status: 'passed',
      artifact_id: artifact.id,
      source: 'trusted-http-producer',
    }));
    assert.equal(verificationResponse.status, 200);
    const verification = (await verificationResponse.json()).data;

    const deliveryResponse = await fetch(
      `${base}/evidence/verifications/${encodeURIComponent(verification.id)}/delivery-check?workspace_id=${encodeURIComponent(WORKSPACE_ID)}`,
      jsonRequest('GET'),
    );
    assert.equal(deliveryResponse.status, 200);
    const delivery = (await deliveryResponse.json()).data;
    assert.equal(delivery.state, 'valid');
    assert.equal(delivery.deliveryAllowed, true);

    writeFileSync(join(workspaceRoot, 'app.txt'), 'evidence-http-workspace-changed');
    const staleResponse = await fetch(
      `${base}/evidence/verifications/${encodeURIComponent(verification.id)}/delivery-check?workspace_id=${encodeURIComponent(WORKSPACE_ID)}`,
      jsonRequest('GET'),
    );
    assert.equal(staleResponse.status, 200);
    const staleDelivery = (await staleResponse.json()).data;
    assert.equal(staleDelivery.state, 'stale');
    assert.equal(staleDelivery.deliveryAllowed, false);
    assert.equal(staleDelivery.renewedVerificationRequired, true);

    const pinnedResponse = await fetch(
      `${base}/evidence/verifications/${encodeURIComponent(verification.id)}/delivery-check?workspace_id=${encodeURIComponent(WORKSPACE_ID)}&artifact_ids=${encodeURIComponent(artifact.id)}`,
      jsonRequest('GET'),
    );
    assert.equal(pinnedResponse.status, 200);
    const pinnedDelivery = (await pinnedResponse.json()).data;
    assert.equal(pinnedDelivery.state, 'stale');
    assert.equal(pinnedDelivery.deliveryAllowed, true);
    assert.equal(pinnedDelivery.renewedVerificationRequired, false);
    assert.equal(pinnedDelivery.reason, 'pinned_artifacts');

    const invalidArtifactQuery = await fetch(
      `${base}/evidence/verifications/${encodeURIComponent(verification.id)}/delivery-check?workspace_id=${encodeURIComponent(WORKSPACE_ID)}&artifact_ids=`,
      jsonRequest('GET'),
    );
    assert.equal(invalidArtifactQuery.status, 400);

    const snapshotResponse = await fetch(
      `${base}/runs/${encodeURIComponent(runId)}/evidence`,
      jsonRequest('GET'),
    );
    assert.equal(snapshotResponse.status, 200);
    const snapshot = (await snapshotResponse.json()).data;
    assert.equal(snapshot.runId, runId);
    assert.equal(snapshot.workspaceVersions.length, 1);
    assert.equal(snapshot.artifacts.length, 1);
    assert.equal(snapshot.verifications.length, 1);
    assert.equal(snapshot.artifacts[0].preview.encoding, 'utf8');
    assert.equal(snapshot.artifacts[0].preview.data.includes(secret), false);
    assert.match(snapshot.artifacts[0].preview.data, /evidence output/);

    const singleResponse = await fetch(
      `${base}/evidence/artifacts/${encodeURIComponent(artifact.id)}?preview_bytes=6`,
      jsonRequest('GET'),
    );
    assert.equal(singleResponse.status, 200);
    const single = (await singleResponse.json()).data;
    assert.equal(single.preview.truncated, true);

    const blobPath = join(
      store.artifactStore.rootDir,
      'sha256',
      artifact.sha256.slice(0, 2),
      artifact.sha256,
    );
    writeFileSync(blobPath, 'tampered-evidence-http');
    const tamperedPreview = await fetch(
      `${base}/evidence/artifacts/${encodeURIComponent(artifact.id)}`,
      jsonRequest('GET'),
    );
    assert.notEqual(tamperedPreview.status, 200);
    const tamperedSnapshot = await fetch(
      `${base}/runs/${encodeURIComponent(runId)}/evidence`,
      jsonRequest('GET'),
    );
    assert.notEqual(tamperedSnapshot.status, 200);

    const invalidBase64 = await fetch(`${base}/evidence/artifacts`, jsonRequest('POST', {
      source: 'bad',
      content_base64: 'not base64!',
    }));
    assert.equal(invalidBase64.status, 400);
  } finally {
    await server.stop();
    store.close();
    rmSync(userDataPath, { recursive: true, force: true });
  }
});
