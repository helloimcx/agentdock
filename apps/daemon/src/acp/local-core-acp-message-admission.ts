import type { EventBus } from '@cc/plugin-sdk';
import type { LocalCoreProjectConfig } from '../router/workspace-router-types.js';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';
import type { LocalThreadRow } from './store/acp-store-types.js';
import type { ThreadMessageInput } from './local-core-acp-content.js';
import type {
  SendThreadMessageOptions,
  ThreadSubmissionDispatcher,
} from './thread-submission-dispatcher.js';
import { submissionBoundary } from './thread-submission-dispatcher.js';
import {
  admitCanonicalSubmission,
  createSubmissionAgentTask,
} from './canonical-submission-admission.js';
import type { ResolvedThreadRouteAdmission } from './local-core-acp-route-admission.js';

export function admitCanonicalThreadMessage(input: {
  store: LocalCoreAcpStore;
  eventBus: EventBus;
  submissionDispatcher: ThreadSubmissionDispatcher;
  threadId: string;
  row: LocalThreadRow;
  content: string;
  isCommand: boolean;
  config: LocalCoreProjectConfig;
  options: SendThreadMessageOptions;
  routeAdmission: ResolvedThreadRouteAdmission;
  log?: (message: string) => void;
}): ReturnType<typeof admitCanonicalSubmission> | undefined {
  const canonicalAdmission = input.options.canonicalAdmission ?? input.routeAdmission?.canonicalAdmission;
  const effectiveOptions = input.routeAdmission
    ? { ...input.options, requestId: input.routeAdmission.canonicalAdmission.requestId }
    : input.options;
  if (!canonicalAdmission) return undefined;
  assertCanonicalMessageAllowed(input.isCommand);
  return admitCanonicalSubmission({
    store: input.store,
    eventBus: input.eventBus,
    submissionDispatcher: input.submissionDispatcher,
    threadId: input.threadId,
    row: input.row,
    content: input.content,
    config: input.config,
    options: effectiveOptions,
    canonical: canonicalAdmission,
    log: input.log,
  });
}

function assertCanonicalMessageAllowed(isCommand: boolean): void {
  if (isCommand) throw new Error('Slash commands are not supported by the managed external execution route.');
}

export function admitQueuedThreadMessage(input: {
  store: LocalCoreAcpStore;
  threadId: string;
  row: LocalThreadRow;
  input: ThreadMessageInput;
  message: ThreadMessageInput;
  content: string;
  isCommand: boolean;
  config: LocalCoreProjectConfig;
  options: SendThreadMessageOptions;
}) {
  return input.store.submissions.admit({
    threadId: input.threadId,
    requestId: input.options.requestId,
    operationKind: input.options.operationKind ?? 'message',
    runtimeType: input.row.agent_type,
    identity: input.options.submissionIdentity ?? {
      input: input.input,
      permissionMode: input.options.permissionMode,
      runtimeEnv: input.options.runtimeEnv,
    },
    payload: {
      input: input.message,
      permissionMode: input.options.permissionMode,
      isCommand: input.isCommand,
      resumeOptions: {
        providerIdOverride: input.options.providerIdOverride,
        agentTypeOverride: input.options.agentTypeOverride,
        channelRoute: input.options.channelRoute,
      },
      requiresRuntimeEnv: Boolean(input.options.runtimeEnv && Object.keys(input.options.runtimeEnv).length),
      boundaryFingerprint: submissionBoundary(input.config),
    },
  }, (submission) => {
    const runId = submission.runId;
    const appended = input.store.appendMessageInTransaction(input.threadId, 'user', input.content, 'final');
    if (input.isCommand) return { messageId: appended.id };
    input.store.updateRun(runId, input.threadId, 'queued');
    const task = createSubmissionAgentTask({
      store: input.store,
      row: input.row,
      threadId: input.threadId,
      runId,
      content: input.content,
      config: input.config,
    });
    return { messageId: appended.id, taskId: task.taskId };
  });
}
