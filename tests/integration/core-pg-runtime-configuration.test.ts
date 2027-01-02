import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync,linkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgRuntimeConfigAuthority } from '../../apps/daemon/src/storage/postgres/runtime-config-authority.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { bootstrapLocalCoreRuntime } from '../../apps/daemon/src/kernel/bootstrap.js';
import { LocalCoreController } from '../../apps/daemon/src/runtime/local-core-controller.js';
const file=process.env.AGENTDOCK_TEST_RUNTIME_CONFIG_PG_CONFIG_FILE;
test('real Core controller and router share PG encrypted config and atomic workspace registry, restart and concurrent updates',{skip:!file},async()=>{
 const root=mkdtempSync(join(tmpdir(),'core-pg-config-')),key=join(root,'key'),bad=join(root,'wrong-key'),workspace=join(root,'workspace');mkdirSync(workspace);
 writeFileSync(key,randomBytes(32),{mode:0o600});writeFileSync(bad,randomBytes(32),{mode:0o600});
 const store=await PgExecutionStore.open(file!);let authority=await PgRuntimeConfigAuthority.open(file!,key,root);
 let controller:LocalCoreController|undefined;
 try{
  const runtime=bootstrapLocalCoreRuntime({userDataPath:join(root,'controller'),configurationAuthority:authority});
  controller=new LocalCoreController(join(root,'controller'),runtime);
  const secret='synthetic-platform-secret-only',project={workspace_id:'fixture-project',name:'fixture-project',agent:{type:'hermes',options:{provider_id:'fixture-provider',work_dir:workspace}},platforms:[]};
  const saved=await controller.saveRuntimeConfig({projects:[project],syntheticSecret:secret});
  assert.equal(saved.storage,'postgres');assert.equal(await runtime.workspaceRouter.getWorkspaceDefaultProviderId('fixture-project'),'fixture-provider');
  assert.equal((await controller.readRuntimeConfig()).config.syntheticSecret,secret);
  assert.equal((await runtime.workspaceRouter.getWorkspaceRegistryEntry('fixture-project')).path,workspace);assert.equal((await runtime.workspaceRouter.listWorkspaceRegistry()).length,1);
  await runtime.workspaceRouter.updateWorkspaceStandards('fixture-project',{enabled:true} as never);
  assert.equal((await controller.readRuntimeConfig()).config.projects?.[0].agent.options?.standards?.enabled,true);
  assert.deepEqual(runtime.store.readRuntimeConfig().config.projects,[]);
  const db=await store.transaction(async c=>{
   const r=(await c.query("SELECT revision,ciphertext,nonce,tag FROM legacy_runtime_document WHERE id=1")).rows[0];
   const p=(await c.query("SELECT w.id,w.display_name,w.path,p.device_id,p.default_runtime_id FROM workspace_registry w JOIN legacy_runtime_projects p ON p.workspace_id=w.id")).rows;
   return {r,p};
  });
  assert.equal(db.r.revision,'2');assert.equal(db.r.ciphertext.includes(Buffer.from(secret)),false);assert.equal(db.r.nonce.length,12);assert.equal(db.r.tag.length,16);assert.equal(db.p[0].id,'fixture-project');assert.equal(db.p[0].default_runtime_id,'hermes');
  await Promise.all(Array.from({length:4},()=>authority.update(c=>({...c,counter:Number(c.counter||0)+1}))));
  assert.equal((await authority.read()).config.counter,4);
  await assert.rejects(authority.save({projects:[project,{...project,name:'duplicate'}]}),/duplicate/i);
  assert.equal((await authority.read()).config.counter,4);
  await assert.rejects(authority.save({projects:[{...project,agent:{type:'hermes',options:{work_dir:root}}}]}),/outside every project/i);
  await assert.rejects(authority.save({projects:[{...project,agent:{type:'hermes',options:{}}}]}),/outside every project/i);
  await assert.rejects(authority.save({projects:[{...project,agent:{type:'hermes',options:{cwd:workspace}}}]}),/outside every project/i);
  const hardlink=join(workspace,'linked-key');linkSync(key,hardlink);
  await assert.rejects(authority.read(),/private 32-byte file/i);
  rmSync(hardlink);
  const nativeDir=join(root,'native-workspace');mkdirSync(nativeDir);
  const identity=await PgIdentityStore.open(store,key);
  try{
   await identity.putProvider({id:'native-provider',name:'native',baseUrl:'http://127.0.0.1:9/v1',model:'fixture',apiKey:'synthetic'},0);
   await identity.createWorkspace({workspaceId:'native-workspace',displayName:'native-workspace',workDir:nativeDir,providerId:'native-provider',providerRevision:1,allowRead:true});
   await assert.rejects(authority.save({projects:[project,{name:'native-workspace',agent:{type:'hermes',options:{work_dir:nativeDir}},platforms:[]}]}),/native identity binding/i);
   assert.equal((await authority.read()).config.counter,4);
  }finally{identity.close();}

  await store.transaction(async c=>{
   await c.query("CREATE FUNCTION fixture_config_rollback() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic config rollback'; END $$");
   await c.query("CREATE TRIGGER fixture_config_rollback BEFORE UPDATE ON legacy_runtime_document FOR EACH ROW EXECUTE FUNCTION fixture_config_rollback()");
  });
  await assert.rejects(authority.save({projects:[{...project,workspace_id:'rollback-project'}]}),/synthetic config rollback/);
  assert.ok((await authority.listRegistry()).some(w=>w.workspaceId==='fixture-project'));assert.equal((await authority.read()).config.counter,4);
  await store.transaction(async c=>{await c.query('DROP TRIGGER fixture_config_rollback ON legacy_runtime_document');await c.query('DROP FUNCTION fixture_config_rollback()');});
  await controller.close();controller=undefined;await authority.close();
  await assert.rejects(PgRuntimeConfigAuthority.open(file!,bad,root),/authentication/i);
  await assert.rejects(PgRuntimeConfigAuthority.open(file!,key,workspace),/base directory/i);
  authority=await PgRuntimeConfigAuthority.open(file!,key,root);
  assert.equal((await authority.read()).config.syntheticSecret,secret);assert.equal((await authority.read()).config.counter,4);
 }finally{await controller?.close();await authority.close();await store.close();rmSync(root,{recursive:true,force:true});}
});
