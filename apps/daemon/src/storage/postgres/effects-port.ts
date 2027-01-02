import type { PoolClient } from 'pg';
/** Narrow transaction capability, independent of the Core execution repository. */
export interface PgEffectsPort {
  transaction<T>(work: (client: PoolClient) => Promise<T>, mode?: 'write' | 'snapshot'): Promise<T>;
}
export interface EffectClaim {
  submission: { id: string; threadId: string };
  token: string;
  epoch: string;
}
export async function bumpEffectRevision(c: PoolClient, threadId: string) {
  await c.query('UPDATE thread_runtime_revisions SET revision=revision+1 WHERE thread_id=$1', [threadId]);
}
