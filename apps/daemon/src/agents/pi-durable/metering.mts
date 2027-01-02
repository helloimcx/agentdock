import type { Conversation, EntryId, Cursor } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { DurableMetering, DurableModelUsage } from './protocol.js';

function usage(value: unknown): DurableModelUsage['usage'] {
  if (!value || typeof value !== 'object') return null;
  const u = value as Record<string, unknown>;
  const fields = [u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens];
  if (!fields.every((x) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 1_000_000_000))
    return null;
  const [input, output, cacheRead, cacheWrite, totalTokens] = fields as number[];
  if (!totalTokens || totalTokens !== input + output + cacheRead + cacheWrite) return null;
  return { input, output, cacheRead, cacheWrite, totalTokens };
}
/** Durable entries are stable on replay, unlike a before/after conversation-wide counter. */
export async function readDurableMetering(
  conversation: Conversation,
  first: EntryId,
  last: EntryId,
  submissionId: string,
): Promise<DurableMetering> {
  const entries: DurableModelUsage[] = [];
  let cursor: Cursor | undefined,
    sawFirst = false,
    sawLast = false;
  try {
    for (let page = 0; page < 10; page++) {
      const batch = await conversation.entries(
        { minEntryId: first, maxEntryId: last },
        100,
        cursor,
        BACKGROUND_CONTEXT,
      );
      for (const row of batch.items) {
        if (row.id === first) sawFirst = true;
        if (row.id === last) sawLast = true;
        if (row.kind !== 'pi.assistant') continue;
        const model = row.model?.[0];
        const m = model as { role?: string; model?: string; usage?: unknown } | undefined;
        entries.push({
          entryId: String(row.id),
          modelId: m?.role === 'assistant' && typeof m.model === 'string' ? m.model : undefined,
          usage: usage(m?.usage),
        });
      }
      cursor = batch.next;
      if (!cursor) break;
    }
  } catch {
    return { submissionId, complete: false, entries };
  }
  return { submissionId, complete: !cursor && sawFirst && sawLast && entries.length > 0, entries };
}
