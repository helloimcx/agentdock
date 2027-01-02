import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomBytes } from 'node:crypto';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalAiCoreServer } from '../../apps/daemon/src/runtime/server.js';
import { LocalCoreController } from '../../apps/daemon/src/runtime/local-core-controller.js';
import { bootstrapLocalCoreRuntime } from '../../apps/daemon/src/kernel/bootstrap.js';
import { PgModelProviderAuthority } from '../../apps/daemon/src/storage/postgres/model-provider-authority.js';
import { PgRuntimeConfigAuthority } from '../../apps/daemon/src/storage/postgres/runtime-config-authority.js';
import { PgExecutionStore } from '../../apps/daemon/src/storage/postgres/execution-store.js';
import { PgIdentityStore } from '../../apps/daemon/src/storage/postgres/identity-store.js';
import { canonicalSubmissionJson } from '../../apps/daemon/src/acp/store/submission-store.js';
const file=process.env.AGENTDOCK_TEST_PROVIDER_AUTHORITY_PG_CONFIG_FILE;

test('normal HTTP provider CRUD and Core route share versioned encrypted PostgreSQL provider authority with native pins',{skip:!file},async()=>{
 const root=mkdtempSync(join(tmpdir(),'pg-provider-authority-')),key=join(root,'key'),cwd=join(root,'workspace'),native=join(root,'native');mkdirSync(cwd);mkdirSync(native);writeFileSync(key,randomBytes(32),{mode:0o600});
 const store=await PgExecutionStore.open(file!),config=await PgRuntimeConfigAuthority.open(file!,key,root),providers=await PgModelProviderAuthority.open(file!,key);
 const runtime=bootstrapLocalCoreRuntime({userDataPath:join(root,'controller'),configurationAuthority:config,providerAuthority:providers});
 const controller=new LocalCoreController(join(root,'controller'),runtime);
 const server=new LocalAiCoreServer({controller,store:controller.store,workspaceRouter:controller.workspaceRouter,providerAuthority:providers} as any,{port:0});
 const secret='synthetic-provider-key-only',ts='2027-01-01T00:00:00.000Z';
 const old={id:'provider-old',name:'Historical provider',base_url:'http://127.0.0.1:9/v1',model:'fixture',api_key:secret,models:[],env:{TOKEN:'synthetic-env-only'},createdAt:ts,updatedAt:ts};
 const snapshotSha='a'.repeat(64),digest=createHash('sha256').update(canonicalSubmissionJson(old)+'\n').digest('hex');
 try{
  await store.transaction(async c=>{await c.query('CREATE TABLE legacy_execution_import_manifest(id integer PRIMARY KEY,snapshot_sha256 text NOT NULL)');await c.query('INSERT INTO legacy_execution_import_manifest VALUES(1,$1)',[snapshotSha]);});
  await assert.rejects(providers.importHistorical([old],snapshotSha,'b'.repeat(64)),/digest mismatch/);
  assert.equal((await providers.importHistorical([old],snapshotSha,digest)).targetDigest,digest);
  assert.deepEqual(await providers.get(old.id),old);
  // The format tag is authenticated too: stripping it cannot turn the
  // encrypted full document into an old API key.
  await store.transaction(async c=>{await c.query("UPDATE model_providers SET envelope=envelope-'format' WHERE id=$1 AND revision=1",[old.id]);});
  await assert.rejects(providers.get(old.id),/authentication/i);
  await store.transaction(async c=>{await c.query("UPDATE model_providers SET envelope=envelope||jsonb_build_object('format','desktop-provider-v1') WHERE id=$1 AND revision=1",[old.id]);});
  assert.deepEqual(await providers.get(old.id),old);

  await server.start();const base='http://127.0.0.1:'+(server as any).server.address().port+'/api/local/v1';
  async function request(method:string,path:string,body?:unknown){const res=await fetch(base+path,{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});assert.equal(res.status,200);return (await res.json()).data;}
  assert.equal((await request('GET','/providers')).providers[0].id,old.id);
  const created=await request('POST','/providers',{name:'New provider',base_url:'http://127.0.0.1:9/v1',model:'fixture',api_key:'synthetic-new',unit_price_in:1});
  assert.equal(created.id,'new-provider');assert.equal((await providers.get(created.id))?.unit_price_in,1);
  await controller.saveRuntimeConfig({projects:[{workspace_id:'legacy-test',name:'legacy-test',agent:{type:'hermes',options:{work_dir:cwd,provider_id:created.id}},platforms:[]}]});
  assert.equal(await runtime.workspaceRouter.getWorkspaceDefaultProviderId('legacy-test'),created.id);
  assert.equal(await runtime.workspaceRouter.getWorkspaceAgentType('legacy-test'),'hermes');
  assert.deepEqual(runtime.store.listModelProviders(),[]);
  const identity=await PgIdentityStore.open(store,key);
  try{
   await identity.createWorkspace({workspaceId:'native-test',displayName:'native-test',workDir:native,providerId:old.id,providerRevision:1,allowRead:true});
   const updated=await request('PUT','/providers/'+old.id,{...old,api_key:'synthetic-next'});
   assert.equal(updated.api_key,'synthetic-next');assert.equal((await identity.resolve('native-test')).env.OPENAI_API_KEY,secret);
   await assert.rejects(providers.remove(old.id),/pinned/);
  }finally{identity.close();}
  await request('DELETE','/providers/'+created.id);assert.equal(await providers.get(created.id),undefined);
  const newIdentity=await PgIdentityStore.open(store,key);
  try{await assert.rejects(newIdentity.createWorkspace({workspaceId:'deleted-provider-workspace',displayName:'deleted',workDir:native,providerId:created.id,providerRevision:1,allowRead:true}),/no longer available/);}finally{newIdentity.close();}
  const persisted=await store.transaction(async c=>(await c.query('SELECT envelope::text FROM model_providers')).rows.map(r=>r.envelope).join(''));
  assert.equal(persisted.includes(secret),false);assert.equal(persisted.includes('synthetic-env-only'),false);
 }finally{await server.stop();await controller.close();await config.close();await providers.close();await store.close();rmSync(root,{recursive:true,force:true});}
});
