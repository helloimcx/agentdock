import type {
  AgentTask,
  DesktopBridgeEvent,
  ExternalRunSnapshot,
} from '@cc/superai-contracts';

export interface ExternalRunReplayFeedMessage {
  readonly id: string;
  readonly role?: 'user' | 'assistant' | 'system';
  readonly kind?: 'final' | 'progress' | 'system';
  readonly content: string;
  readonly bridgeKind?: DesktopBridgeEvent['bridgeKind'];
  readonly bridgeStatus?: DesktopBridgeEvent['bridgeStatus'];
  readonly timestamp: string;
}

export interface ExternalRunReplayFeed {
  readonly startedAtMs: number;
  readonly bridgeSessionKey?: string;
  readonly messages: readonly ExternalRunReplayFeedMessage[];
}

export function runStartedAtMs(task: AgentTask | undefined): number {
  return Date.parse(task?.startedAt || task?.createdAt || '');
}

export function replayFeedFromSnapshot(snapshot: ExternalRunSnapshot): ExternalRunReplayFeed {
  return {
    startedAtMs: runStartedAtMs(snapshot.task),
    bridgeSessionKey: snapshot.thread?.bridgeSessionKey,
    messages: snapshot.thread?.messages || [],
  };
}
