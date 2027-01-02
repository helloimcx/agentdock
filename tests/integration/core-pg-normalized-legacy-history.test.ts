import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { importNormalizedLegacyHistory } from '../../apps/daemon/src/storage/postgres/normalized-legacy-history-import.js';
const source=process.env.AGENTDOCK_TEST_SHADOW_HISTORY_PG_CONFIG_FILE;
const writer=process.env.AGENTDOCK_TEST_SHADOW_HISTORY_WRITE_CONFIG_FILE;
const target=process.env.AGENTDOCK_TEST_LEGACY_HISTORY_IMPORT_PG_CONFIG_FILE;
test('archive row-level security that hides an entire thread cannot claim complete import',{skip:!source||!target},async()=>{
 const directory=mkdtempSync(join(tmpdir(),'agentdock-shadow-rls-'));
 const file=join(directory,'rls.json');
 try{
  const config=JSON.parse(readFileSync(source!,'utf8'));config.schema='shadow_history_rls';
  writeFileSync(file,JSON.stringify(config),{mode:0o600});
  await assert.rejects(importNormalizedLegacyHistory(file,target!),/row.level security|row security|RLS|policy|read-only|isolated/i);
  const store=await PgExecutionStore.open(target!);
  try{assert.equal((await store.transaction(c=>c.query('SELECT count(*)::int n FROM threads'))).rows[0].n,0);}finally{await store.close();}
 }finally{rmSync(directory,{recursive:true,force:true});}
});
test('real PostgreSQL raw history is normalized losslessly, including a NUL message and archived orphan, without creating executable work',{skip:!source||!writer||!target},async()=>{
 await assert.rejects(importNormalizedLegacyHistory(writer!,target!),/read-only/);
 const empty=await PgExecutionStore.open(target!);
 try{
  // Identity facts can exist before a thread; the full destination must be empty.
  await empty.transaction(async c=>{await c.query("INSERT INTO workspace_registry(id,display_name,path) VALUES('fixture-nonempty','fixture','/fixture')");});
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/empty/);
  await empty.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int n FROM threads')).rows[0].n,0);
   await c.query("DELETE FROM workspace_registry WHERE id='fixture-nonempty'");
  });
  await empty.transaction(async c=>{
   await c.query("CREATE FUNCTION fixture_history_import_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic history import failure'; END $$");
   await c.query('CREATE TRIGGER fixture_history_import_failure BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION fixture_history_import_failure()');
  });
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/database operation failed/);
  await empty.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int AS n FROM threads')).rows[0].n,0);
   assert.equal((await c.query('SELECT count(*)::int AS n FROM messages')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_history_import_failure ON messages');
   await c.query('DROP FUNCTION fixture_history_import_failure()');
   // A later thread import can mutate an earlier verified row; final scan must catch it.
   await c.query("CREATE FUNCTION fixture_history_late_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='thread-b' THEN UPDATE threads SET title='changed after earlier verification' WHERE id='thread-a'; END IF; RETURN NEW; END $$");
   await c.query('CREATE TRIGGER fixture_history_late_mutation AFTER INSERT ON threads FOR EACH ROW EXECUTE FUNCTION fixture_history_late_mutation()');
  });
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/digest|checksum|mismatch/i);
  await empty.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int AS n FROM threads')).rows[0].n,0);
   assert.equal((await c.query('SELECT count(*)::int AS n FROM messages')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_history_late_mutation ON threads');
   await c.query('CREATE CONSTRAINT TRIGGER fixture_history_deferred_mutation AFTER INSERT ON threads DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_history_late_mutation()');
  });
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/digest|checksum|mismatch/i);
  await empty.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int AS n FROM threads')).rows[0].n,0);
   assert.equal((await c.query('SELECT count(*)::int AS n FROM messages')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_history_deferred_mutation ON threads');await c.query('DROP FUNCTION fixture_history_late_mutation()');
   await c.query("CREATE FUNCTION fixture_history_side_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO workspace_registry(id,display_name,path) VALUES('fixture-side-effect','fixture','/fixture') ON CONFLICT DO NOTHING; RETURN NEW; END $$");
   await c.query('CREATE TRIGGER fixture_history_side_effect AFTER INSERT ON threads FOR EACH ROW EXECUTE FUNCTION fixture_history_side_effect()');
  });
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/empty|business/i);
  await empty.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int AS n FROM threads')).rows[0].n,0);
   assert.equal((await c.query('SELECT count(*)::int AS n FROM workspace_registry')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_history_side_effect ON threads');await c.query('DROP FUNCTION fixture_history_side_effect()');
  });
 }finally{await empty.close();}
 const result=await importNormalizedLegacyHistory(source!,target!);
 assert.equal(result.threads,2);assert.equal(result.messages,3);assert.equal(result.orphans,1);assert.equal(result.nulMessages,1);
 assert.equal(result.sourceDigest,result.targetDigest);
 const store=await PgExecutionStore.open(target!);
 try {
  const a=await store.snapshot('thread-a',2);
  assert.equal(a.thread.history_count,3);assert.equal(a.thread.agent_type,'hermes');assert.equal(a.hasMore,true);
  assert.deepEqual(a.messages.map(m=>m.content),['binary\0message','permission']);
  assert.equal(a.messages[0].bridge_kind,'tool');assert.match(a.messages[0].tool_call_json??'',/fixture output/);
  assert.equal(a.messages[1].bridge_status,'awaiting_input');
  assert.equal((await store.snapshot('thread-a',2,1)).messages[0].content,'original');
  assert.equal((await store.snapshot('thread-b')).messages.length,0);
  assert.equal(await store.ownsThread('thread-a','workspace-b'),false);
  assert.equal(a.runs.length,0);assert.equal(a.tasks.length,0);assert.equal(a.submissions.length,0);
  assert.equal(a.finals.length,0);assert.equal(a.approvals.length,0);assert.equal(a.deliveries.length,0);
  assert.equal(await store.nextPending('workspace-a','boundary'),undefined);
  await assert.rejects(importNormalizedLegacyHistory(source!,target!),/empty/i);
  assert.equal((await store.snapshot('thread-a')).messages.length,3);
 } finally {await store.close();}
});
