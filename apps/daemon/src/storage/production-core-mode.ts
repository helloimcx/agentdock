import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** The regular daemon owns the complete Core store. A narrow PG pilot is not a valid fallback. */
export function selectProductionCoreStorage(env: Record<string, string | undefined> = process.env): 'sqlite' {
  const mode = env.AGENTDOCK_CORE_STORAGE;
  if ((mode !== undefined && mode !== 'sqlite') || env.AGENTDOCK_CORE_POSTGRES_CONFIG_FILE !== undefined) {
    throw Error('Production Core storage: PostgreSQL is not yet available for the complete production Core. No fallback or database was opened.');
  }
  return 'sqlite';
}

/** A paired PG Core owns this data directory. Never implicitly create a SQLite authority alongside it. */
export function assertProductionCoreDirectory(userDataPath: string): void {
  if (lstatSync(join(userDataPath, 'core-pg-pilot.identity'), { throwIfNoEntry: false })) {
    throw Error('Production Core storage: data directory is bound to a paired PostgreSQL pilot. Explicit migration is required.');
  }
}
