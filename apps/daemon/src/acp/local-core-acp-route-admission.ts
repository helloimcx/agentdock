import { randomUUID } from 'node:crypto';
import type { RunKind } from '@cc/superai-contracts';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { ThreadMessageInput } from './local-core-acp-content.js';
import type { SendThreadMessageOptions } from './thread-submission-dispatcher.js';
import { asPrincipalId, asRunId, asSubmissionId } from '../execution/run-contracts.js';
import {
  mapLocalAcpRunIdentity,
  resolveRouteOwnership,
  routeForRuntimeType,
  type ExecutionRoute,
  type RouteOwnershipGuard,
} from '../execution/route-execution.js';
import { submissionBoundary } from './thread-submission-dispatcher.js';

type CanonicalAdmission = NonNullable<SendThreadMessageOptions['canonicalAdmission']>;
export type ResolvedThreadRouteAdmission = Awaited<ReturnType<typeof resolveRouteAdmission>>;

export async function resolveRouteAdmission(input: {
  store: LocalCoreAcpStore;
  routeOwnership: RouteOwnershipGuard;
  threadId: string;
  runtimeType: string;
  workspaceId: string;
  input: ThreadMessageInput;
  message: ThreadMessageInput;
  config: LocalCoreProjectConfig;
  options: SendThreadMessageOptions;
}): Promise<{ canonicalAdmission: CanonicalAdmission } | undefined> {
  const route = input.options.executionRoute ?? routeForRuntimeType(input.runtimeType);
  const operationKind = input.options.operationKind ?? 'message';
  const requestId = input.options.requestId ?? `request:${randomUUID()}`;
  const prior = input.store.submissions
    .byRequestId(requestId, operationKind)
    .find((submission) => submission.threadId === input.threadId);
  if (prior) {
    const priorRun = await input.store.runCoordinator.getRun(asRunId(prior.runId));
    if (!priorRun || priorRun.kind === 'legacy') return undefined;
    return {
      canonicalAdmission: await admitManagedRouteRequest({
        ...input,
        route,
        kind: priorRun.kind,
        principalId: priorRun.principalId ?? asPrincipalId('principal:local'),
        scope: priorRun.workspaceId ?? input.workspaceId,
        requestId,
        operationKind,
      }),
    };
  }
  const plan = resolveRouteOwnership(
    route,
    input.runtimeType,
    process.env,
    input.options.routeModeOverride,
  );
  await input.routeOwnership.assertNewAdmission(input.threadId, plan.mode, route);
  if (plan.mode !== 'managed') return undefined;
  return {
    canonicalAdmission: await admitManagedRouteRequest({
      ...input,
      route,
      kind: plan.kind,
      principalId: asPrincipalId('principal:local'),
      scope: input.workspaceId,
      requestId,
      operationKind,
    }),
  };
}

async function admitManagedRouteRequest(input: {
  store: LocalCoreAcpStore;
  route: ExecutionRoute;
  kind: RunKind;
  principalId: ReturnType<typeof asPrincipalId>;
  scope: string;
  threadId: string;
  workspaceId: string;
  runtimeType: string;
  requestId: string;
  operationKind: string;
  input: ThreadMessageInput;
  message: ThreadMessageInput;
  config: LocalCoreProjectConfig;
  options: SendThreadMessageOptions;
}): Promise<CanonicalAdmission> {
  const resumeOptions = {
    providerIdOverride: input.options.providerIdOverride,
    agentTypeOverride: input.options.agentTypeOverride,
    channelRoute: input.options.channelRoute,
  };
  const payload = {
    input: input.message,
    permissionMode: input.options.permissionMode,
    isCommand: false,
    resumeOptions,
    requiresRuntimeEnv: Boolean(input.options.runtimeEnv && Object.keys(input.options.runtimeEnv).length),
    boundaryFingerprint: submissionBoundary(input.config),
    executionRoute: input.route,
  };
  const identity = input.options.submissionIdentity ?? {
    input: input.input,
    permissionMode: input.options.permissionMode,
    runtimeEnv: input.options.runtimeEnv,
  };
  const probeRunId = `run:agentdock::${randomUUID()}:${Date.now()}`;
  const probeSubmissionId = `submission:${randomUUID()}`;
  const admission = await input.store.managedRuns.admit({
    runId: asRunId(probeRunId),
    submissionId: asSubmissionId(probeSubmissionId),
    threadId: input.threadId,
    requestId: input.requestId,
    operationKind: input.operationKind,
    runtimeType: input.runtimeType,
    principalId: input.principalId,
    scope: input.scope,
    workspaceId: input.workspaceId,
    kind: input.kind,
    payload,
    identity,
  });
  const canonical = {
    runId: String(admission.run.id),
    submissionId: String(admission.submissionId),
    requestId: input.requestId,
    operationKind: input.operationKind,
  };
  if (input.route === 'local-acp' || input.route === 'pi-durable') {
    mapLocalAcpRunIdentity(canonical);
  }
  return canonical;
}
