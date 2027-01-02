import test from 'node:test';
import assert from 'node:assert/strict';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { importNormalizedLegacyHistory } from '../../apps/daemon/src/storage/postgres/normalized-legacy-history-import.js';
import { importNormalizedLegacyExecution } from '../../apps/daemon/src/storage/postgres/normalized-legacy-execution-import.js';
const history=process.env.AGENTDOCK_TEST_EXECUTION_BASE_HISTORY_PG_CONFIG_FILE;
const execution=process.env.AGENTDOCK_TEST_SHADOW_EXECUTION_PG_CONFIG_FILE;
const target=process.env.AGENTDOCK_TEST_LEGACY_EXECUTION_IMPORT_PG_CONFIG_FILE;
test('normalized execution imports terminal facts and accounts for unresolved originals without triggering work',{skip:!history||!execution||!target},async()=>{
 const importedHistory=await importNormalizedLegacyHistory(history!,target!);
 const lineage={snapshotSha256:"a".repeat(64),normalizedHistorySha256:importedHistory.sourceDigest,archiveFactsSha256:"25c86e314052a90d1294631845ff6ded3695c534ce6c1f8173075f1f36395c17"};
 const store=await PgExecutionStore.open(target!);
 try{
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,{...lineage,archiveFactsSha256:"b".repeat(64)}),/archive digest mismatch/i);
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,{...lineage,normalizedHistorySha256:"b".repeat(64)}),/history digest mismatch/i);
  await store.transaction(async c=>{assert.equal((await c.query("SELECT count(*)::int n FROM runs")).rows[0].n,0);});
  await store.transaction(async c=>{await c.query("CREATE FUNCTION fixture_exec_import_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic execution import failure'; END $$");await c.query('CREATE TRIGGER fixture_exec_import_failure BEFORE INSERT ON agent_tasks FOR EACH ROW EXECUTE FUNCTION fixture_exec_import_failure()');});
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,lineage),/database operation failed/);
  await store.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int n FROM runs')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_exec_import_failure ON agent_tasks');await c.query('DROP FUNCTION fixture_exec_import_failure()');
   await c.query("CREATE FUNCTION fixture_exec_late_history_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE messages SET content='changed' WHERE id='m0'; RETURN NEW; END $$");
   await c.query('CREATE CONSTRAINT TRIGGER fixture_exec_late_history_change AFTER INSERT ON runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_exec_late_history_change()');
  });
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,lineage),/digest mismatch/);
  assert.equal((await store.snapshot('thread-a')).messages[0].content,'original');
  await store.transaction(async c=>{
   await c.query('DROP TRIGGER fixture_exec_late_history_change ON runs');await c.query('DROP FUNCTION fixture_exec_late_history_change()');
   await c.query("CREATE FUNCTION fixture_exec_side_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO workspace_registry(id,display_name,path) VALUES('fixture-side-effect','fixture','/fixture') ON CONFLICT DO NOTHING; RETURN NEW; END $$");
   await c.query('CREATE TRIGGER fixture_exec_side_effect AFTER INSERT ON runs FOR EACH ROW EXECUTE FUNCTION fixture_exec_side_effect()');
  });
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,lineage),/unrelated business facts/);
  await store.transaction(async c=>{
   assert.equal((await c.query('SELECT count(*)::int n FROM workspace_registry')).rows[0].n,0);
   await c.query('DROP TRIGGER fixture_exec_side_effect ON runs');await c.query('DROP FUNCTION fixture_exec_side_effect()');
  });
  const r=await importNormalizedLegacyExecution(execution!,target!,lineage);
  assert.deepEqual(r.imported,{runs:3,agent_tasks:2,run_final_results:1,thread_runtime_revisions:2});
  assert.deepEqual(r.excluded,{runs:2,agent_tasks:3,run_final_results:1,thread_runtime_revisions:1});
  assert.equal(r.sourceDigest,r.targetDigest);
  assert.equal(r.archiveFactsDigest,lineage.archiveFactsSha256);
  assert.equal(r.snapshotSha256,lineage.snapshotSha256);
  const manifest=await store.transaction(async c=>(await c.query("SELECT snapshot_sha256,archive_facts_digest,source_counts FROM legacy_execution_import_manifest")).rows[0]);
  assert.equal(manifest.snapshot_sha256,lineage.snapshotSha256);assert.equal(manifest.archive_facts_digest,lineage.archiveFactsSha256);
  assert.deepEqual(manifest.source_counts,{runs:5,agent_tasks:5,run_final_results:2,thread_runtime_revisions:3});
  const snap=await store.snapshot('thread-a');
  assert.equal(snap.runs.length,1);assert.equal(snap.runs[0].status,'completed');
  assert.equal(snap.tasks[0].runtime_id,'claudecode'); // immutable historical owner, not current runtime
  assert.equal(snap.finals.length,0);assert.equal(snap.submissions.length,0);assert.equal(snap.revision,'99');
  assert.equal(await store.nextPending('workspace-a','boundary'),undefined);
  const b=await store.snapshot('thread-b');assert.equal(b.runs.length,2);assert.equal(b.finals[0].content,'exact final');
  const excluded=await store.transaction(async c=>(await c.query('SELECT reason,count(*)::int AS n FROM legacy_execution_import_exclusions GROUP BY reason')).rows);
  assert.equal(excluded.reduce((sum,row)=>sum+row.n,0),7);
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,lineage),/already|empty/i);
 }finally{await store.close();}
});
