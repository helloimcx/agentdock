import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgShadowHistoryReadPort } from '../../apps/daemon/src/storage/postgres/shadow-history-read.js';

const config = process.env.AGENTDOCK_TEST_SHADOW_HISTORY_PG_CONFIG_FILE;
test('shadow history read port must refuse any non-stage or public target before opening', async (t) => {
  const dir=mkdtempSync(join(tmpdir(),'pg-shadow-history-invalid-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const base={host:'127.0.0.1',port:5432,database:'agentdock_history_stage',user:'fixture_shadow_reader',password:'fixture-only',schema:'shadow_history_fixture'};
  for(const invalid of [{host:'example.invalid'},{database:'agentdock_lab'},{schema:'core_history_stage'}]) {
    const path=join(dir, 'config.json');writeFileSync(path,JSON.stringify({...base,...invalid}),{mode:0o600});
    await assert.rejects(PgShadowHistoryReadPort.open(path,'workspace-a'),/Shadow history configuration/);
  }
});

test('real PG isolated shadow reads legacy ACP thread IDs, NUL bytes, tool fields and pages; no orphan or cross-workspace access', {skip:!config},async()=>{
  const reader=await PgShadowHistoryReadPort.open(config!,'workspace-a');
  try {
    const threads=await reader.listThreads('workspace-a'); assert.equal(threads.length,1); assert.equal(threads[0].id,'thread-a'); assert.equal(threads[0].agentType,'hermes'); assert.equal(threads[0].live,false);
    await assert.rejects(reader.listThreads('workspace-b'),/not found/i);
    await assert.rejects(reader.getThread('thread-b'),/not found/i);
    await assert.rejects(reader.getThread('deleted-thread'),/not found/i);
    const page=await reader.getThread('thread-a',{limit:2}); assert.equal(page.messages.length,2); assert.equal(page.messages[0].content,'binary\0message'); assert.equal(page.messages[0].toolCall?.name,'Terminal'); assert.equal(page.messages[0].bridgeKind,'tool'); assert.equal(page.messages[1].bridgeStatus,'awaiting_input'); assert.equal(page.hasMore,true); assert.equal(page.firstSeq,1); assert.equal(page.lastSeq,2); assert.equal(page.live,false);
    const older=await reader.getThread('thread-a',{limit:2,beforeSeq:1}); assert.equal(older.messages.length,1); assert.equal(older.messages[0].content,'original'); assert.equal(older.hasMore,false);
    await assert.rejects(reader.getThread('thread-a',{limit:201}),/history window/i);
    await assert.rejects(reader.getThread('thread-a',{beforeSeq:-1}),/history window/i);
  } finally { await reader.close(); }
});

const writerConfig=process.env.AGENTDOCK_TEST_SHADOW_HISTORY_WRITE_CONFIG_FILE;
test('shadow history refuses a role with column write privileges even though transactions default read-only',{skip:!writerConfig},async()=>{
  await assert.rejects(PgShadowHistoryReadPort.open(writerConfig!,'workspace-a'),/read-only role/);
});

test('shadow history refuses an archive without a stable unique (thread,seq) constraint',{skip:!config},async(t)=>{
  const dir=mkdtempSync(join(tmpdir(),'shadow-unstable-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'config.json'); const cfg=JSON.parse(readFileSync(config!,'utf8'));writeFileSync(path,JSON.stringify({...cfg,schema:'shadow_history_unstable'}),{mode:0o600});
  await assert.rejects(async()=>{const opened=await PgShadowHistoryReadPort.open(path,'workspace-a');await opened.close();},/verified shadow tables/);
});

test('shadow history refuses ambiguous thread identities shared across workspaces even with stable message sequence',{skip:!config},async(t)=>{
  const dir=mkdtempSync(join(tmpdir(),'shadow-ambiguous-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'config.json'); const cfg=JSON.parse(readFileSync(config!,'utf8'));writeFileSync(path,JSON.stringify({...cfg,schema:'shadow_history_ambiguous'}),{mode:0o600});
  await assert.rejects(async()=>{const opened=await PgShadowHistoryReadPort.open(path,'workspace-a');await opened.close();},/verified shadow tables/);
});

test('shadow read refuses inherited relations and a wrong message sequence type',{skip:!config},async(t)=>{
  const dir=mkdtempSync(join(tmpdir(),'shadow-inherited-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'config.json'); const cfg=JSON.parse(readFileSync(config!,'utf8'));
  for(const schema of ['shadow_history_inherited','shadow_history_wrong_type','shadow_history_wrong_thread_type']) {
    writeFileSync(path,JSON.stringify({...cfg,schema}),{mode:0o600});
    await assert.rejects(async()=>{const opened=await PgShadowHistoryReadPort.open(path,'workspace-a');await opened.close();},/verified shadow tables/);
  }
});
