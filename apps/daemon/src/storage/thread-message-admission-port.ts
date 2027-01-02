import type { AgentTaskCreateInput } from '@cc/superai-contracts';
import type { ThreadSubmission } from '../acp/store/submission-store.js';
import type { LocalCoreAcpStore } from '../acp/local-core-acp-store.js';

/** Persisted intent is distinct from a runtime or external side effect. */
export interface ThreadMessageAdmissionInput {
  submission: {
    threadId: string;
    requestId?: string;
    operationKind: 'message'|'action';
    runtimeType: string;
    payload: unknown;
    /** Transient identity is hashed; it is never written as submission payload. */
    identity?: unknown;
  };
  content: string;
  /** A local slash command records the message and receipt without a Run/Task. */
  task?: Omit<AgentTaskCreateInput,'threadId'> & { deviceId: string };
}
export type ThreadMessageAdmissionResult = {submission:ThreadSubmission;deduplicated:boolean};
export type AdmissionCommitted = (result:ThreadMessageAdmissionResult)=>void;
export interface ThreadMessageAdmissionPort {
  /** Hook runs after commit, before the result is delivered, to register process-local dispatch context. */
  admitMessage(input:ThreadMessageAdmissionInput,onCommitted?:AdmissionCommitted):Promise<ThreadMessageAdmissionResult>;
}

type SqliteAdmissionStore=Pick<LocalCoreAcpStore,'submissions'|'appendMessageInTransaction'|'updateRun'|'createAgentTask'>;
/** Atomically commit submission + user message + optional Run, Task and task audit using the current SQLite transaction. */
export function sqliteThreadMessageAdmissionPort(store:SqliteAdmissionStore):ThreadMessageAdmissionPort {
  return {async admitMessage(input,onCommitted) {
    const result=store.submissions.admit(input.submission,(submission)=>{
      const threadId=submission.threadId, runId=submission.runId;
      const message=store.appendMessageInTransaction(threadId,'user',input.content,'final');
      if(!input.task)return {messageId:message.id};
      store.updateRun(runId,threadId,'queued');
      const task=store.createAgentTask({...input.task,threadId,runId,status:'queued'});
      return {messageId:message.id,taskId:task.taskId};
    });
    onCommitted?.(result);
    return result;
  }};
}
