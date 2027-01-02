import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import type { DesktopModelProvider,DesktopModelProviderInput } from '@cc/superai-contracts';
import type { ModelProviderAuthority } from '../model-provider-authority.js';
import { slugifyProviderId } from '../../acp/store/model-provider-store.js';
import { PgExecutionStore } from './execution-store.js';
import { readCorePgConfig } from './core-config.js';
import { compatibilityLedgerExists } from './native-admission-boundary.js';
import { initializeIdentityKey,verifyIdentityKeyBoundary,readPgIdentityKey,openModelProviderDocument,sealModelProviderDocument,safeProviderEndpointProjection,type ProviderRow } from './identity-store.js';
const lockSql="SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':provider_authority',1))";
async function initialize(c:PoolClient,key:Buffer,keyPath:string){
 await c.query(lockSql);await initializeIdentityKey(c,key,keyPath);
 if(!(await c.query("SELECT to_regclass('core_provider_heads') AS heads")).rows[0]?.heads){
  await c.query('CREATE TABLE core_provider_heads(id text PRIMARY KEY,revision integer NOT NULL,deleted boolean NOT NULL DEFAULT false,FOREIGN KEY(id,revision) REFERENCES model_providers(id,revision))');
  await c.query('INSERT INTO core_provider_heads(id,revision) SELECT id,max(revision) FROM model_providers GROUP BY id');
 }
}
async function current(c:PoolClient,id:string){
 return (await c.query<ProviderRow>('SELECT p.* FROM core_provider_heads h JOIN model_providers p ON p.id=h.id AND p.revision=h.revision WHERE h.id=$1 AND NOT h.deleted',[id])).rows[0];
}
async function clearSessions(c:PoolClient){
 await c.query('LOCK TABLE threads IN EXCLUSIVE MODE');
 if((await c.query("SELECT 1 FROM runs WHERE status IN ('queued','running','awaiting_input') LIMIT 1")).rowCount||(await c.query("SELECT 1 FROM thread_submissions WHERE status IN ('pending','dispatching','running','unknown') LIMIT 1")).rowCount)throw Error('Provider credential change requires idle and reconciled execution boundary.');
 if(await compatibilityLedgerExists(c)&&(await c.query("SELECT 1 FROM compat_submissions WHERE status IN ('pending','running','unknown') LIMIT 1")).rowCount)throw Error('Provider credential change requires reconciled compatibility receipts.');
 await c.query("UPDATE threads SET acp_session_id=NULL,acp_supports_load=0,acp_launch_config_key=NULL,updated_at=$1",[new Date().toISOString()]);
}
function text(v:unknown){return String(v||'').trim()||undefined;}
function num(v:unknown){return typeof v==='number'&&Number.isFinite(v)?v:undefined;}
function dto(input:DesktopModelProviderInput,id:string,createdAt:string,updatedAt:string):DesktopModelProvider{
 return {id,name:text(input.name)||id,api_key:text(input.api_key),base_url:text(input.base_url),model:text(input.model),models:Array.isArray(input.models)?input.models:[],thinking:text(input.thinking),env:input.env&&typeof input.env==='object'?input.env:{},unit_price_in:num(input.unit_price_in),unit_price_out:num(input.unit_price_out),unit_price_cache:num(input.unit_price_cache),createdAt,updatedAt};
}
async function allocate(c:PoolClient,name:string){
 const root=slugifyProviderId(name,'provider');let id=root,n=2;
 while((await c.query('SELECT 1 FROM core_provider_heads WHERE id=$1',[id])).rowCount)id=root+'-'+n++;
 return id;
}
function providerDigest(values:DesktopModelProvider[]){
 const h=createHash('sha256');for(const v of [...values].sort((a,b)=>Buffer.compare(Buffer.from(a.id),Buffer.from(b.id))))h.update(canonicalSubmissionJson(v)+'\n');
 return h.digest('hex');
}
async function writeVersion(c:PoolClient,key:Buffer,value:DesktopModelProvider,revision:number){
 const row={id:value.id,revision,name:value.name,base_url:safeProviderEndpointProjection(value.base_url),model:value.model||''};
 const envelope=sealModelProviderDocument(key,row,value);
 const stored=(await c.query<ProviderRow>('INSERT INTO model_providers(id,revision,name,base_url,model,envelope,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[row.id,row.revision,row.name,row.base_url,row.model,JSON.stringify(envelope),value.updatedAt])).rows[0];
 await c.query('INSERT INTO core_provider_heads(id,revision,deleted) VALUES($1,$2,false) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,deleted=false',[row.id,row.revision]);
 return openModelProviderDocument(key,stored);
}
/** One versioned provider table for native pinned revisions and the normal
 * Core provider catalog. Current-head tombstones preserve old durable pins. */
export class PgModelProviderAuthority implements ModelProviderAuthority{
 private constructor(private readonly store:PgExecutionStore,private readonly key:Buffer,private readonly keyPath:string){}
 static async open(configFile:string,keyPath:string){
  const cfg=await readCorePgConfig(configFile);
  const lab=cfg.pool.database==='agentdock_lab'&&(cfg.schema.startsWith('core_provider_authority_')||cfg.schema.startsWith('core_runtime_config_provider_'));
  const stage=/^agentdock_[a-z0-9_]{1,40}_stage$/.test(String(cfg.pool.database))&&cfg.schema.startsWith('core_legacy_history_');
  if(!lab&&!stage)throw Error('Provider authority requires isolated lab or legacy staging schema.');
  const key=await readPgIdentityKey(keyPath),store=await PgExecutionStore.open(configFile,{identity:cfg.identity,user:cfg.user});
  try{await store.transaction(c=>initialize(c,key,keyPath));return new PgModelProviderAuthority(store,key,keyPath);}
  catch(e){key.fill(0);await store.close();throw e;}
 }
 async close(){this.key.fill(0);await this.store.close();}
 private async assertKey(){const current=await readPgIdentityKey(this.keyPath);try{if(!current.equals(this.key))throw Error('Provider key changed.');}finally{current.fill(0);}await this.store.transaction(c=>verifyIdentityKeyBoundary(c,this.key,this.keyPath),'snapshot');}
 async list(){
  await this.assertKey();
  return this.store.transaction(async c=>(await c.query<ProviderRow>('SELECT p.* FROM core_provider_heads h JOIN model_providers p ON p.id=h.id AND p.revision=h.revision WHERE NOT h.deleted ORDER BY p.name,p.id')).rows.map(p=>openModelProviderDocument(this.key,p)),'snapshot');
 }
 async get(id:string){
  await this.assertKey();
  return this.store.transaction(async c=>{const row=await current(c,id);return row?openModelProviderDocument(this.key,row):undefined;},'snapshot');
 }
 upsert(input:DesktopModelProviderInput){return this.write(input,false);}
 update(id:string,input:DesktopModelProviderInput){return this.write({...input,id},true);}
 private async write(input:DesktopModelProviderInput,mustExist:boolean){
  await this.assertKey();
  return this.store.transaction(async c=>{
   await c.query(lockSql);
   const id=text(input.id)||await allocate(c,input.name),prior=await current(c,id),old=prior?openModelProviderDocument(this.key,prior):undefined;
   if(mustExist&&!prior)throw Error('Provider not found.');
   if((await c.query('SELECT 1 FROM core_provider_heads WHERE id=$1 AND deleted',[id])).rowCount)throw Error('Deleted provider identity cannot be reused.');
   const ts=new Date().toISOString(),value=dto(input,id,old?.createdAt||ts,ts);
   if(old&&(old.api_key!==value.api_key||old.base_url!==value.base_url))await clearSessions(c);
   const n=(await c.query('SELECT COALESCE(MAX(revision),0)::int AS n FROM model_providers WHERE id=$1',[id])).rows[0].n;
   return writeVersion(c,this.key,value,n+1);
  });
 }
 private async assertHistoricalDestination(c:PoolClient,snapshotSha256:string){
  await c.query('SET LOCAL row_security=off');
  const relations=(await c.query<{relname:string;relkind:string;relrowsecurity:boolean}>("SELECT relname,relkind,relrowsecurity FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p','f') ORDER BY relname")).rows;
  if(relations.some(r=>r.relkind!=='r'||r.relrowsecurity||!/^[_a-z][_a-z0-9]*$/.test(r.relname)))throw Error('Historical provider requires ordinary isolated relations without row-security filtering.');
  await c.query('LOCK TABLE '+relations.map(r=>r.relname).join(',')+' IN ACCESS EXCLUSIVE MODE');
  if((await c.query("SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal LIMIT 1")).rowCount)throw Error('Historical provider import refuses user triggers.');
  if((await c.query("SELECT 1 FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' LIMIT 1")).rowCount)throw Error('Historical provider import refuses user rewrite rules.');
  if((await c.query('SELECT 1 FROM model_providers LIMIT 1')).rowCount||(await c.query('SELECT 1 FROM core_provider_heads LIMIT 1')).rowCount)throw Error('Provider stage must be empty.');
  const manifest=(await c.query('SELECT snapshot_sha256 FROM legacy_execution_import_manifest WHERE id=1')).rows[0];
  if(manifest?.snapshot_sha256!==snapshotSha256)throw Error('Provider historical snapshot lineage mismatch.');
 }
 /** Offline historical provider import; never changes sessions or activates routes. */
 async importHistorical(values:DesktopModelProvider[],snapshotSha256:string,sourceDigest:string){
  await this.assertKey();
  if(!/^[a-f0-9]{64}$/.test(snapshotSha256)||!/^[a-f0-9]{64}$/.test(sourceDigest)||providerDigest(values)!==sourceDigest)throw Error('Provider historical source digest mismatch.');
  if(new Set(values.map(v=>v.id)).size!==values.length||values.some(v=>!v.id||!v.name||!Number.isFinite(Date.parse(v.createdAt))||!Number.isFinite(Date.parse(v.updatedAt))))throw Error('Invalid historical provider record.');
  return this.store.transaction(async c=>{
   await c.query(lockSql);
   await this.assertHistoricalDestination(c,snapshotSha256);
   for(const value of values)await writeVersion(c,this.key,value,1);
   await c.query('SET CONSTRAINTS ALL IMMEDIATE');
   const target=(await c.query<ProviderRow>('SELECT p.* FROM core_provider_heads h JOIN model_providers p ON p.id=h.id AND p.revision=h.revision WHERE NOT h.deleted')).rows.map(v=>openModelProviderDocument(this.key,v));
   const targetDigest=providerDigest(target);if(targetDigest!==sourceDigest||target.length!==values.length)throw Error('Provider historical final digest mismatch.');
   const raw=(await c.query('SELECT count(*)::int AS n,count(*) FILTER(WHERE revision<>1)::int AS other FROM model_providers')).rows[0];
   const heads=(await c.query('SELECT count(*)::int AS n,count(*) FILTER(WHERE deleted OR revision<>1)::int AS other FROM core_provider_heads')).rows[0];
   if(raw.n!==values.length||raw.other||heads.n!==values.length||heads.other)throw Error('Provider historical version reconciliation mismatch.');
   await c.query('CREATE TABLE legacy_provider_import_manifest(id integer PRIMARY KEY CHECK(id=1),snapshot_sha256 text NOT NULL,provider_digest text NOT NULL,provider_count integer NOT NULL)');
   await c.query('INSERT INTO legacy_provider_import_manifest VALUES(1,$1,$2,$3)',[snapshotSha256,targetDigest,target.length]);
   return {count:target.length,sourceDigest,targetDigest};
  });
 }
 async remove(id:string){
  await this.assertKey();
  return this.store.transaction(async c=>{
   await c.query(lockSql);
   if((await c.query('SELECT 1 FROM runtime_config WHERE provider_id=$1',[id])).rowCount)throw Error('Provider pinned by a durable runtime; explicit migration required.');
   await clearSessions(c);
   await c.query('UPDATE core_provider_heads SET deleted=true WHERE id=$1',[id]);return {deleted:true};
  });
 }
}
