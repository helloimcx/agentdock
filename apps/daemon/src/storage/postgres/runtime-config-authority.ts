import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open,realpath } from 'node:fs/promises';
import { isAbsolute,resolve,relative } from 'node:path';
import type { PoolClient } from 'pg';
import type { DesktopConnectConfig,DesktopProjectConfig,RuntimeConfigState,WorkspaceRegistryEntry } from '@cc/superai-contracts';
import { migrateDesktopConnectConfig } from '../../runtime/config-migration.js';
import { workspacePathFromProject } from '../../runtime/workspace-project-registry.js';
import { validateRuntimeConfiguration,type ConfigMutation,type RuntimeConfigAuthority } from '../runtime-config-authority.js';
import { PgExecutionStore } from './execution-store.js';
import { readCorePgConfig } from './core-config.js';

const DDL=`CREATE TABLE legacy_runtime_document(id integer PRIMARY KEY CHECK(id=1),revision bigint NOT NULL CHECK(revision>0),key_id text NOT NULL,nonce bytea NOT NULL,tag bytea NOT NULL,ciphertext bytea NOT NULL,updated_at text NOT NULL);
CREATE TABLE legacy_runtime_projects(workspace_id text PRIMARY KEY REFERENCES workspace_registry(id),device_id text NOT NULL,default_runtime_id text NOT NULL);`;
type ConfigRow={revision:string;key_id:string;nonce:Buffer;tag:Buffer;ciphertext:Buffer;updated_at:string};
type RegistryRow={id:string;display_name:string;path:string;device_id:string|null};
async function readKey(path:string){
 if(!isAbsolute(path))throw Error('Runtime configuration key path must be absolute.');
 const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=await f.stat();if(!st.isFile()||st.size!==32||(st.mode&0o077)!==0||st.uid!==process.getuid?.())throw Error('Runtime configuration key must be a private 32-byte file.');
  const key=await f.readFile();if(key.length!==32)throw Error('Runtime configuration key length changed.');return key;
 }finally{await f.close();}
}
async function validateKeyBoundary(keyPath:string,baseDir:string,projects:DesktopProjectConfig[]){
 const knownKey=await realpath(keyPath);
 for(const project of projects){
  const workDir=workspacePathFromProject(project);if(!workDir)continue;
  const absolute=resolve(baseDir,workDir),directory=await realpath(absolute).catch(()=>absolute);
  const rel=relative(directory,knownKey);
  if(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'))throw Error('Runtime configuration key must be outside every project workspace.');
 }
}
function keyId(key:Buffer){return createHash('sha256').update(key).digest('hex');}
function aad(revision:string,id:string){return Buffer.from('agentdock-core-runtime-config:v1:'+id+':'+revision);}
function seal(config:DesktopConnectConfig,key:Buffer,revision:string){
 const nonce=randomBytes(12),id=keyId(key),cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(aad(revision,id));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify(config),'utf8'),cipher.final()]);
 return {id,nonce,tag:cipher.getAuthTag(),ciphertext};
}
function unseal(row:ConfigRow,key:Buffer){
 try{
  if(row.key_id!==keyId(key))throw Error('wrong key');
  const cipher=createDecipheriv('aes-256-gcm',key,row.nonce);cipher.setAAD(aad(row.revision,row.key_id));cipher.setAuthTag(row.tag);
  const config=JSON.parse(Buffer.concat([cipher.update(row.ciphertext),cipher.final()]).toString('utf8'));
  if(!config||typeof config!=='object'||Array.isArray(config))throw Error('invalid document');
  return config as DesktopConnectConfig;
 }catch{throw Error('Runtime configuration authentication failed.');}
}
async function doc(c:PoolClient){return (await c.query<ConfigRow>('SELECT * FROM legacy_runtime_document WHERE id=1')).rows[0];}
function state(baseDir:string,config:DesktopConnectConfig,row?:ConfigRow,warnings?:string[]):RuntimeConfigState{
 return {storage:'postgres',databasePath:'postgresql:private-schema',baseDir,config,...(row?{updatedAt:row.updated_at}:{}),...(warnings?.length?{warnings}:{})};
}
async function configRegistry(c:PoolClient){
 return (await c.query<RegistryRow>('SELECT w.id,w.display_name,w.path,p.device_id FROM workspace_registry w LEFT JOIN legacy_runtime_projects p ON p.workspace_id=w.id ORDER BY w.id')).rows;
}
function normalizedProjects(projects:DesktopProjectConfig[],existing:RegistryRow[]){
 const seen=new Set<string>();
 return projects.map(p=>{
  const name=String(p.name||'').trim(),matches=existing.filter(e=>e.display_name===p.name);
  const explicit=String(p.workspace_id||'').trim();
  if(!explicit&&matches.length>1)throw Error('Ambiguous workspace display name.');
  const id=explicit||matches[0]?.id||name;
  if(!name||!id||seen.has(id))throw Error('Duplicate or invalid runtime workspace ID.');
  seen.add(id);return {...p,workspace_id:id};
 });
}
async function reconcileRegistry(c:PoolClient,projects:DesktopProjectConfig[],existing:RegistryRow[]){
 const ids=projects.map(p=>p.workspace_id!);
 for(const p of projects){
  const id=p.workspace_id!,previous=existing.find(e=>e.id===id),path=workspacePathFromProject(p);
  const device=String(p.device_id||p.agent?.options?.device_id||previous?.device_id||'local').trim();
  if(previous&&(await c.query('SELECT 1 FROM runtime_config WHERE workspace_id=$1',[id])).rowCount&&(previous.display_name!==p.name||previous.path!==path))throw Error('Runtime workspace has a separate native identity binding; explicit reconciliation required.');
  await c.query('INSERT INTO workspace_registry(id,display_name,path) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,path=excluded.path',[id,p.name,path]);
  await c.query('INSERT INTO legacy_runtime_projects(workspace_id,device_id,default_runtime_id) VALUES($1,$2,$3) ON CONFLICT(workspace_id) DO UPDATE SET device_id=excluded.device_id,default_runtime_id=excluded.default_runtime_id',[id,device,p.agent?.type||'']);
 }
 const removed=(await c.query("DELETE FROM legacy_runtime_projects WHERE NOT(workspace_id=ANY($1::text[])) RETURNING workspace_id",[ids])).rows;
 // A native identity binding owns its workspace; do not erase it when a legacy project vanishes.
 for(const row of removed)await c.query('DELETE FROM workspace_registry WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM runtime_config WHERE workspace_id=$1)',[row.workspace_id]);
}
async function initialize(c:PoolClient){
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_runtime_document',0))");
 const r=(await c.query("SELECT to_regclass('legacy_runtime_document') AS document,to_regclass('legacy_runtime_projects') AS projects")).rows[0];
 if(!r.document&&!r.projects)await c.query(DDL);
 else if(!r.document||!r.projects)throw Error('Incomplete runtime configuration schema.');
}
/** Isolated PG configuration authority for real controller/routing composition tests,
 * not yet a production bootstrap selector. Config including platform secrets is
 * authenticated/encrypted; the project registry stores only route metadata. */
export class PgRuntimeConfigAuthority implements RuntimeConfigAuthority {
 private constructor(private readonly store:PgExecutionStore,private readonly key:Buffer,private readonly keyPath:string,private readonly baseDir:string){}
 static async open(configFile:string,keyPath:string,baseDir:string){
  const cfg=await readCorePgConfig(configFile);
  const lab=cfg.pool.database==='agentdock_lab'&&cfg.schema.startsWith('core_runtime_config_');
  const stage=/^agentdock_[a-z0-9_]{1,40}_stage$/.test(String(cfg.pool.database))&&cfg.schema.startsWith('core_legacy_history_');
  if((!lab&&!stage)||!isAbsolute(baseDir))throw Error('Runtime configuration requires isolated PG lab or legacy staging schema and absolute base directory.');
  const key=await readKey(keyPath),store=await PgExecutionStore.open(configFile,{identity:cfg.identity,user:cfg.user});
  try{await store.transaction(async c=>{await initialize(c);const row=await doc(c);if(row)await validateKeyBoundary(keyPath,baseDir,unseal(row,key).projects||[]);});return new PgRuntimeConfigAuthority(store,key,keyPath,baseDir);}
  catch(e){key.fill(0);await store.close();throw e;}
 }
 async close(){this.key.fill(0);await this.store.close();}
 async read(){
  return this.store.transaction(async c=>{const row=await doc(c);return state(this.baseDir,row?unseal(row,this.key):{projects:[]},row);},'snapshot');
 }
 async listRegistry():Promise<WorkspaceRegistryEntry[]>{
  return this.store.transaction(async c=>{
   const rows=(await c.query(`SELECT w.id,w.display_name,w.path,w.created_at,p.device_id,p.default_runtime_id,
     d.updated_at,
     (SELECT count(*)::int FROM agent_tasks a WHERE a.workspace_id=w.id AND a.status IN ('created','queued','running','waiting_for_user')) AS active_tasks,
     ARRAY(SELECT id FROM agent_tasks a WHERE a.workspace_id=w.id ORDER BY a.updated_at DESC,a.id LIMIT 8) AS recent
     FROM workspace_registry w LEFT JOIN legacy_runtime_projects p ON p.workspace_id=w.id LEFT JOIN legacy_runtime_document d ON d.id=1 ORDER BY w.display_name,w.id`)).rows;
   return rows.map(r=>({workspaceId:r.id,displayName:r.display_name,path:r.path,deviceId:r.device_id||'local',defaultRuntimeId:r.default_runtime_id||undefined,createdAt:r.created_at.toISOString(),updatedAt:r.updated_at||r.created_at.toISOString(),health:{status:'unknown',summary:'Workspace health has not been checked.',issues:[]},activeTaskCount:r.active_tasks,recentTaskIds:r.recent,metadata:r.device_id?{source:'runtime-project'}:{}}));
  },'snapshot');
 }
 save(config:DesktopConnectConfig){return this.update(()=>config);}
 async update(change:ConfigMutation){
  return this.store.transaction(async c=>{
   await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_runtime_document',0))");
   const row=await doc(c),current=row?unseal(row,this.key):{projects:[]};
   const migrated=migrateDesktopConnectConfig(validateRuntimeConfiguration(change(current)));
   const existing=await configRegistry(c);
   const config={...migrated.config,projects:normalizedProjects(migrated.config.projects||[],existing)};
   await validateKeyBoundary(this.keyPath,this.baseDir,config.projects);
   const revision=(BigInt(row?.revision||'0')+1n).toString(),protectedConfig=seal(config,this.key,revision),ts=new Date().toISOString();
   await reconcileRegistry(c,config.projects,existing);
   const stored=(await c.query<ConfigRow>(`INSERT INTO legacy_runtime_document(id,revision,key_id,nonce,tag,ciphertext,updated_at) VALUES(1,$1,$2,$3,$4,$5,$6)
   ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,key_id=excluded.key_id,nonce=excluded.nonce,tag=excluded.tag,ciphertext=excluded.ciphertext,updated_at=excluded.updated_at RETURNING *`,
    [revision,protectedConfig.id,protectedConfig.nonce,protectedConfig.tag,protectedConfig.ciphertext,ts])).rows[0];
   return state(this.baseDir,unseal(stored,this.key),stored,migrated.warnings);
  });
 }
}
