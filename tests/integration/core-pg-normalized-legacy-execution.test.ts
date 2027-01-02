import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { importNormalizedLegacyHistory } from '../../apps/daemon/src/storage/postgres/normalized-legacy-history-import.js';
import { importNormalizedLegacyReceipts, verifyInertHistoricalCompatibilityIn } from '../../apps/daemon/src/storage/postgres/normalized-legacy-receipts-import.js';
import { importNormalizedLegacyExecution } from '../../apps/daemon/src/storage/postgres/normalized-legacy-execution-import.js';
const history=process.env.AGENTDOCK_TEST_EXECUTION_BASE_HISTORY_PG_CONFIG_FILE;
const execution=process.env.AGENTDOCK_TEST_SHADOW_EXECUTION_PG_CONFIG_FILE;
const target=process.env.AGENTDOCK_TEST_LEGACY_EXECUTION_IMPORT_PG_CONFIG_FILE;
test('normalized execution imports terminal facts and accounts for unresolved originals without triggering work',{skip:!history||!execution||!target},async()=>{
 const importedHistory=await importNormalizedLegacyHistory(history!,target!);
 const lineage={snapshotSha256:"a".repeat(64),normalizedHistorySha256:importedHistory.sourceDigest,archiveFactsSha256:"4057ad36cc7d2a194a8d596572bc088ea629820e1959ee5f0334fe87b141f16f"};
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
  assert.deepEqual(r.imported,{runs:4,agent_tasks:3,run_final_results:1,thread_runtime_revisions:2});
  assert.deepEqual(r.excluded,{runs:2,agent_tasks:3,run_final_results:1,thread_runtime_revisions:1});
  assert.equal(r.sourceDigest,r.targetDigest);
  assert.equal(r.archiveFactsDigest,lineage.archiveFactsSha256);
  assert.equal(r.snapshotSha256,lineage.snapshotSha256);
  const manifest=await store.transaction(async c=>(await c.query("SELECT snapshot_sha256,archive_facts_digest,source_counts FROM legacy_execution_import_manifest")).rows[0]);
  assert.equal(manifest.snapshot_sha256,lineage.snapshotSha256);assert.equal(manifest.archive_facts_digest,lineage.archiveFactsSha256);
  assert.deepEqual(manifest.source_counts,{runs:6,agent_tasks:6,run_final_results:2,thread_runtime_revisions:3});
  const snap=await store.snapshot('thread-a');
  assert.equal(snap.runs.length,2);assert.equal(snap.runs.find(x=>x.id==='completed')?.status,'completed');
  assert.equal(snap.tasks.find(x=>x.id==='task-completed')?.runtime_id,'claudecode'); // immutable historical owner, not current runtime
  assert.equal(snap.finals.length,0);assert.equal(snap.submissions.length,0);assert.equal(snap.revision,'99');
  assert.equal(await store.nextPending('workspace-a','boundary'),undefined);
  const b=await store.snapshot('thread-b');assert.equal(b.runs.length,2);assert.equal(b.finals[0].content,'exact final');
  const excluded=await store.transaction(async c=>(await c.query('SELECT reason,count(*)::int AS n FROM legacy_execution_import_exclusions GROUP BY reason')).rows);
  assert.equal(excluded.reduce((sum,row)=>sum+row.n,0),7);
  await assert.rejects(importNormalizedLegacyExecution(execution!,target!,lineage),/already|empty/i);
  const receiptLineage={...lineage,acceptedExecutionSha256:r.targetDigest,receiptFactsSha256:'e8913da17791bc782f61696a3f68db5d007798c29545fe16554c98ae2a22aea7'};
  await assert.rejects(importNormalizedLegacyReceipts(execution!,target!,{...receiptLineage,receiptFactsSha256:'b'.repeat(64)}),/digest mismatch/i);
  await assert.rejects(importNormalizedLegacyReceipts(execution!,target!,{...receiptLineage,acceptedExecutionSha256:'b'.repeat(64)}),/lineage mismatch/i);
  await store.transaction(async c=>{assert.equal((await c.query("SELECT to_regclass('compat_submissions') AS ledger")).rows[0].ledger,null);});
  const scratch=mkdtempSync(join(tmpdir(),'receipt-source-fixture-'));
  try{
   const mismatch=join(scratch,'mismatch.json');
   writeFileSync(mismatch,JSON.stringify({...JSON.parse(readFileSync(execution!,'utf8')),schema:'shadow_execution_bad_receipt_fixture'}),{mode:0o600});
   await assert.rejects(importNormalizedLegacyReceipts(mismatch,target!,{...receiptLineage,receiptFactsSha256:'d31dfc10daa57a62d5c2c12b496981fe2732de205fbafb9589082be4c1a913ee'}),/Task reference or runtime mismatch/);
   await store.transaction(async c=>{assert.equal((await c.query("SELECT to_regclass('compat_submissions') AS ledger")).rows[0].ledger,null);});
  }finally{rmSync(scratch,{recursive:true,force:true});}
  const receipts=await importNormalizedLegacyReceipts(execution!,target!,receiptLineage);
  assert.equal(receipts.count,3);assert.equal(receipts.unknown,1);assert.equal(receipts.actions,1);
  assert.equal(receipts.sourceDigest,receipts.targetDigest);
  await store.transaction(c=>verifyInertHistoricalCompatibilityIn(c,lineage.snapshotSha256));
  await assert.rejects(store.transaction(async c=>{
   await c.query("UPDATE compat_submissions SET claim_epoch=1 WHERE id='receipt-unknown'");
   await verifyInertHistoricalCompatibilityIn(c,lineage.snapshotSha256);
  }),/not an inert historical ledger/);

  await store.transaction(async c=>{
   const rows=(await c.query("SELECT id,status,run_id,message_id,claim_token,lease_until FROM compat_submissions ORDER BY id")).rows;
   assert.deepEqual(rows.map(x=>[x.id,x.status,x.run_id,x.message_id]),[['receipt-action','completed','synthetic-action-run',null],['receipt-complete','completed','completed','m0'],['receipt-unknown','unknown','uncertain','m0']]);
   assert.ok(rows.every(x=>x.claim_token===null&&x.lease_until===null));
  });
  await assert.rejects(importNormalizedLegacyReceipts(execution!,target!,receiptLineage),/already|isolated/i);
 }finally{await store.close();}
});
