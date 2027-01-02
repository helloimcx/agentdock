import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { PoolConfig } from 'pg';
import { postgresStorageIdentity } from '../../agents/pi-durable/postgres-config.cjs';
export interface CorePgConfig {
  schema: string;
  identity: string;
  user: string;
  pool: PoolConfig;
}
const allowed = new Set(['host', 'port', 'database', 'user', 'password', 'schema']);
async function readPrivateFile(file: string): Promise<Record<string, unknown>> {
  const stat = await lstat(file);
  if (
    !isAbsolute(file) ||
    process.platform === 'win32' ||
    !stat.isFile() ||
    stat.size > 8192 ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw Error();
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((k) => !allowed.has(k)))
    throw Error();
  return raw as Record<string, unknown>;
}
function parseConfig(d: Record<string, unknown>): CorePgConfig {
  const ident = (x: unknown): x is string => typeof x === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(x);
  const { host, port, database, user, password, schema } = d;
  if (host !== '127.0.0.1' && host !== '::1') throw Error();
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  if (
    !ident(database) ||
    !ident(user) ||
    !ident(schema) ||
    !schema.startsWith('core_') ||
    typeof password !== 'string' ||
    !password
  )
    throw Error();
  return {
    schema,
    identity: postgresStorageIdentity(host,port,database,schema),
    user,
    pool: {
      host,
      port,
      database,
      user,
      password,
      options: `-c search_path=${schema}`,
      max: 4,
      connectionTimeoutMillis: 5000,
      statement_timeout: 30000,
    },
  };
}
/** Explicit isolated local pilot. Never accept a raw connection URL or public endpoint. */
export async function readCorePgConfig(file: string): Promise<CorePgConfig> {
  try {
    return parseConfig(await readPrivateFile(file));
  } catch {
    throw Error(
      'Invalid Core PostgreSQL configuration; use an owner-only local JSON file and dedicated core_* schema.',
    );
  }
}
