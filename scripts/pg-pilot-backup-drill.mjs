import { Client } from 'pg';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, openSync, fsyncSync, closeSync, chmodSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import process from 'node:process';

/** Synthetic lab only. Single exported MVCC snapshot for both schemas, manifest and one archive. */
const [core, durable, out] = process.argv.slice(2);
if (
  !/^core_schedule_[a-z0-9_]+$/.test(core ?? '') ||
  !/^durable_schedule_[a-z0-9_]+$/.test(durable ?? '') ||
  !out ||
  !isAbsolute(out)
)
  throw Error(
    'Usage: node scripts/pg-pilot-backup-drill.mjs core_schedule_FIXTURE durable_schedule_FIXTURE /absolute/new/private-dir',
  );
const host = process.env.PG_DRILL_SOCKET || '/tmp',
  user = process.env.USER;
if (!host.startsWith('/') || !user) throw Error('Local Unix socket and authorized lab role required.');
const db = 'agentdock_lab',
  bin = process.env.PG_DRILL_BIN || '/opt/homebrew/opt/postgresql@17/bin';
const cli = ['--host', host, '--username', user, '--dbname', db, '--no-password'];
const schemas = [core, durable];
const ident = (x) => '"' + x.replaceAll('"', '""') + '"';
const literal = (x) => "'" + x.replaceAll("'", "''") + "'";
const ns = schemas.map(literal).join(',');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const query = (sql) => client.query(sql);
const client = new Client({ host, user, database: db });
const config =
  "SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO ISO,YMD; SET LOCAL bytea_output='hex'; SET LOCAL extra_float_digits=3; SET LOCAL search_path=pg_catalog,public;\n";
function manifestSql(tables, sequences) {
  let sql = config;
  sql += `SELECT jsonb_build_object('kind','catalog','value',jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,'type',c.relkind) ORDER BY n.nspname,c.relname)) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN (${ns}) AND c.relkind IN ('r','S');\n`;
  sql += `SELECT jsonb_build_object('kind','columns','value',jsonb_agg(jsonb_build_object('schema',table_schema,'table',table_name,'name',column_name,'type',data_type,'nullable',is_nullable,'default',column_default,'identity',is_identity) ORDER BY table_schema,table_name,ordinal_position)) FROM information_schema.columns WHERE table_schema IN (${ns});\n`;
  sql += `SELECT jsonb_build_object('kind','constraints','value',jsonb_agg(jsonb_build_object('schema',n.nspname,'table',c.relname,'name',k.conname,'definition',pg_get_constraintdef(k.oid)) ORDER BY n.nspname,c.relname,k.conname)) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN (${ns});\n`;
  sql += `SELECT jsonb_build_object('kind','indexes','value',jsonb_agg(jsonb_build_object('schema',schemaname,'table',tablename,'name',indexname,'definition',indexdef) ORDER BY schemaname,tablename,indexname)) FROM pg_indexes WHERE schemaname IN (${ns});\n`;
  for (const row of tables) {
    const name = ident(row.schema) + '.' + ident(row.name);
    sql += `SELECT jsonb_build_object('kind','table','schema',${literal(row.schema)},'name',${literal(row.name)},'count',count(*),'sha256',encode(sha256(convert_to(coalesce(string_agg(d,',' ORDER BY d COLLATE "C"),''),'UTF8')),'hex')) FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') d FROM ${name} t) q;\n`;
  }
  for (const row of sequences) {
    const name = ident(row.schema) + '.' + ident(row.name);
    sql += `SELECT jsonb_build_object('kind','sequence','schema',${literal(row.schema)},'name',${literal(row.name)},'lastValue',last_value,'isCalled',is_called) FROM ${name};\n`;
  }
  return sql;
}
function psql(input) {
  return execFileSync(join(bin, 'psql'), [...cli, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}
function durableWrite(file, content) {
  writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
  const fd = openSync(file, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
try {
  await client.connect();
  await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const v = (await query(`SELECT version FROM ${ident(core)}.core_execution_meta WHERE id=1`)).rows[0]
    ?.version;
  if (![3,4,5,6,7,8,9].includes(v)) throw Error('Require synthetic Core PG v3/v4/v5/v6/v7/v8/v9 pair.');
  if ((await query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN (${ns})`)).rows[0].n !== 2)
    throw Error('Missing pair.');
  const catalog = (
    await query(
      `SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,pg_total_relation_size(c.oid)::text AS bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN (${ns}) AND c.relkind IN ('r','S') ORDER BY n.nspname,c.relname`,
    )
  ).rows;
  const tables = catalog.filter((x) => x.kind === 'r'),
    sequences = catalog.filter((x) => x.kind === 'S');
  if (
    !schemas.every((s) => tables.some((x) => x.schema === s)) ||
    catalog.reduce((n, x) => n + Number(x.bytes), 0) > 64 * 1024 * 1024
  )
    throw Error('Fixture size or pair invalid.');
  for (const t of tables)
    if (
      Number((await query(`SELECT count(*) AS n FROM ${ident(t.schema)}.${ident(t.name)}`)).rows[0].n) >
      100000
    )
      throw Error('Fixture table exceeds row cap.');
  const snapshot = (await query('SELECT pg_export_snapshot() AS id')).rows[0].id;
  if (!/^[0-9A-Fa-f-]+$/.test(snapshot)) throw Error('Invalid snapshot ID.');
  const sql = manifestSql(tables, sequences);
  const before = psql(
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT ' +
      literal(snapshot) +
      ';\n' +
      sql +
      'COMMIT;\n',
  );
  mkdirSync(out, { mode: 0o700 });
  const archive = join(out, 'pair.dump');
  durableWrite(
    join(out, 'fingerprint.sql'),
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n' + sql + 'COMMIT;\n',
  );
  durableWrite(join(out, 'source.jsonl'), before);
  durableWrite(archive, Buffer.alloc(0));
  execFileSync(
    join(bin, 'pg_dump'),
    [
      ...cli,
      '--format=custom',
      '--no-owner',
      '--no-acl',
      '--schema=' + core,
      '--schema=' + durable,
      '--snapshot=' + snapshot,
      '--file=' + archive,
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  chmodSync(archive, 0o600);
  const fd = openSync(archive, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const after = psql(
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET TRANSACTION SNAPSHOT ' +
      literal(snapshot) +
      ';\n' +
      sql +
      'COMMIT;\n',
  );
  if (before !== after) throw Error('Fingerprint changed within backup window; discard backup.');
  await query('COMMIT');
  const meta = {
    database: db,
    schemas,
    coreVersion: v,
    tables: tables.length,
    sequences: sequences.length,
    archiveBytes: readFileSync(archive).length,
    archiveSha256: sha(readFileSync(archive)),
    manifestSha256: sha(Buffer.from(before)),
    createdAt: new Date().toISOString(),
    scope: 'synthetic only; quiesced writers required for sequence and external-effect consistency',
  };
  durableWrite(join(out, 'receipt.json'), JSON.stringify(meta, null, 2) + '\n');
  console.log(JSON.stringify(meta));
} catch (error) {
  try {
    await query('ROLLBACK');
  } catch {}
  process.stderr.write('Synthetic PG backup drill failed; discard incomplete output.\n');
  process.exitCode = 1;
} finally {
  await client.end();
}
