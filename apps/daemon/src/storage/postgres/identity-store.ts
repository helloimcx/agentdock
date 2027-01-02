import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import type { PoolClient } from 'pg';
import type {
  DesktopModelProvider,
  WorkspaceRegistryEntry,
  WorkspaceSummary,
  WorkspaceSecuritySettings,
  RuntimeConfigState,
} from '@cc/superai-contracts';
import type { DurableConfig } from '../../agents/pi-durable/protocol.js';
import { canonicalSubmissionJson } from '../../acp/store/submission-store.js';
import type { PgEffectsPort } from './effects-port.js';

type ProviderInput = { id: string; name: string; baseUrl: string; model: string; apiKey: string };
export type ProviderRow = {
  id: string;
  revision: number;
  name: string;
  base_url: string;
  model: string;
  envelope: Envelope & { format?:string };
  created_at: Date;
};
type Envelope = { nonce: string; tag: string; ciphertext: string };
type WorkspaceInput = {
  workspaceId: string;
  displayName: string;
  workDir: string;
  providerId: string;
  providerRevision: number;
  allowRead: boolean;
};
type Joined = {
  id: string;
  display_name: string;
  path: string;
  created_at: Date;
  provider_id: string;
  provider_revision: number;
  boundary: string;
  permissions: WorkspaceSecuritySettings['permissions'];
};
const permissions = (allowRead: boolean): WorkspaceSecuritySettings['permissions'] => ({
  'workspace.read': allowRead ? 'allow' : 'deny',
  'workspace.write': 'deny',
  'command.execute': 'deny',
  'network.access': 'deny',
  'secrets.access': 'deny',
  'git.modify': 'deny',
});
const fingerprint = (d: DurableConfig) =>
  createHash('sha256').update(canonicalSubmissionJson(d)).digest('hex');
const safeId = (id: string) => /^[a-zA-Z0-9:_-]{1,128}$/.test(id);
function validateProvider(p: ProviderInput) {
  if (!safeId(p.id) || !p.name.trim() || !p.model.trim() || !p.apiKey || p.apiKey.length > 8192)
    throw Error('Invalid provider configuration.');
  const u = new URL(p.baseUrl);
  if (u.username || u.password || u.search || u.hash || !['/', '/v1', '/v1/'].includes(u.pathname))
    throw Error('Provider URL must not embed credentials.');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname)))
    throw Error('Require HTTPS or fixture loopback HTTP.');
}
export async function readPgIdentityKey(file: string) {
  if (!isAbsolute(file)) throw Error('Require absolute private key path.');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.nlink!==1 || st.size !== 32 || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.())
      throw Error('Invalid private identity key.');
    const key = await fd.readFile();
    if (key.length !== 32) throw Error('Invalid private identity key length.');
    return key;
  } finally {
    await fd.close();
  }
}
function ensureOutside(keyPath: string, workDir: string) {
  const p = relative(workDir, keyPath);
  if (p !== '..' && !p.startsWith('../') && !isAbsolute(p))
    throw Error('Identity key must be outside workspace.');
}
async function checkKeyPath(file: string, workDir: string) {
  ensureOutside(await realpath(file), await realpath(workDir));
}
function aad(p: Pick<ProviderRow, 'id' | 'revision' | 'name' | 'base_url' | 'model'>) {
  return Buffer.from(
    canonicalSubmissionJson({
      id: p.id,
      revision: p.revision,
      name: p.name,
      baseUrl: p.base_url,
      model: p.model,
    }),
  );
}
function encrypt(key: Buffer, row: Omit<ProviderRow, 'envelope' | 'created_at'>, secret: string, format?:string): Envelope {
  const nonce = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(format===undefined?aad(row):Buffer.concat([aad(row),Buffer.from(":"+format)]));
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}
function decryptPlaintext(key: Buffer,row:ProviderRow) {
  try {
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(row.envelope.nonce,'base64'));
    decipher.setAAD(row.envelope.format===undefined?aad(row):Buffer.concat([aad(row),Buffer.from(":"+row.envelope.format)]));
    decipher.setAuthTag(Buffer.from(row.envelope.tag,'base64'));
    return Buffer.concat([decipher.update(Buffer.from(row.envelope.ciphertext,'base64')),decipher.final()]).toString('utf8');
  } catch {throw Error('Provider credential authentication failed.');}
}
/** Only a native-compatible non-secret endpoint is projected into indexed plaintext metadata.
 * The exact legacy endpoint (including custom paths or credentials) remains in the encrypted document. */
export function safeProviderEndpointProjection(raw?:string){
 if(!raw)return '';
 try{const u=new URL(raw);if(u.username||u.password||u.search||u.hash||!['/','/v1','/v1/'].includes(u.pathname))return '';if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)))return '';return raw;}catch{return '';}
}
export function sealModelProviderDocument(key:Buffer,row:Omit<ProviderRow,'envelope'|'created_at'>,value:DesktopModelProvider){
  return {...encrypt(key,row,JSON.stringify(value),'desktop-provider-v2'),format:'desktop-provider-v2'};
}
export function openModelProviderDocument(key:Buffer,row:ProviderRow):DesktopModelProvider{
  const value=decryptPlaintext(key,row);
  if(row.envelope.format===undefined)return {id:row.id,name:row.name,base_url:row.base_url,model:row.model,api_key:value||undefined,models:[],env:{},createdAt:row.created_at.toISOString(),updatedAt:row.created_at.toISOString()};
  if(!['desktop-provider-v1','desktop-provider-v2'].includes(row.envelope.format))throw Error('Unknown provider document format.');
  try{
    const p=JSON.parse(value) as DesktopModelProvider;
    if(p.id!==row.id||p.name!==row.name||(row.envelope.format==='desktop-provider-v1'?(p.base_url||''):safeProviderEndpointProjection(p.base_url))!==row.base_url||(p.model||'')!==row.model)throw Error('mismatch');
    return p;
  }catch{throw Error('Provider document authentication failed.');}
}
function decrypt(key:Buffer,row:ProviderRow){
 const p=openModelProviderDocument(key,row);
 validateProvider({id:row.id,name:row.name,baseUrl:row.base_url,model:row.model,apiKey:p.api_key||''});
 return p.api_key!;
}

function publicProvider(row: ProviderRow): DesktopModelProvider & { revision: number; hasCredential: true } {
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    model: row.model,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.created_at.toISOString(),
    revision: row.revision,
    hasCredential: true,
  };
}
function makeConfig(workspaceId: string, workDir: string, row: ProviderRow, secret: string): DurableConfig {
  return {
    workspaceId,
    workDir,
    agentType: 'pi-durable',
    command: 'unused',
    args: [],
    model: row.model,
    env: { OPENAI_API_KEY: secret, OPENAI_BASE_URL: row.base_url },
  };
}
async function provider(c: PoolClient, id: string, revision: number) {
  const r = (
    await c.query<ProviderRow>('SELECT * FROM model_providers WHERE id=$1 AND revision=$2', [id, revision])
  ).rows[0];
  if (!r) throw Error('Provider revision not found.');
  return r;
}
async function joined(c: PoolClient, id: string) {
  const r = (
    await c.query<Joined>(
      'SELECT w.*,r.provider_id,r.provider_revision,r.boundary,s.permissions FROM workspace_registry w JOIN runtime_config r ON r.workspace_id=w.id JOIN workspace_security_settings s ON s.workspace_id=w.id WHERE w.id=$1',
      [id],
    )
  ).rows[0];
  if (!r) throw Error('Workspace not found.');
  return r;
}
/** Managed workspaces cannot be redirected by an inline runtime config. */
export async function checkManagedBoundary(c: PoolClient, config: DurableConfig) {
  const r = (
    await c.query(
      'SELECT r.boundary,s.permissions FROM workspace_registry w LEFT JOIN runtime_config r ON r.workspace_id=w.id LEFT JOIN workspace_security_settings s ON s.workspace_id=w.id WHERE w.id=$1',
      [config.workspaceId],
    )
  ).rows[0];
  if (
    r &&
    (r.boundary !== fingerprint(config) ||
      canonicalSubmissionJson(r.permissions) !== canonicalSubmissionJson(permissions(true)))
  )
    throw Error('Managed workspace runtime boundary or security policy mismatch.');
}
export async function verifyIdentityKeyBoundary(c:PoolClient,key:Buffer,keyFile:string){
 const keyPath=await realpath(keyFile),keyId=createHash('sha256').update(key).digest('hex'),pathId=createHash('sha256').update(keyPath).digest('hex');
 const row=(await c.query('SELECT key_id,key_path_digest FROM pg_identity_meta WHERE id=1')).rows[0];
 if(!row||row.key_id!==keyId||row.key_path_digest!==pathId)throw Error('Identity key or canonical path mismatch.');
 for(const row of (await c.query('SELECT path FROM workspace_registry')).rows){const workDir=await realpath(row.path).catch(()=>row.path);ensureOutside(keyPath,workDir);}
}
export async function initializeIdentityKey(c:PoolClient,key:Buffer,keyFile:string){
 const keyId=createHash('sha256').update(key).digest('hex'),keyPath=await realpath(keyFile),pathId=createHash('sha256').update(keyPath).digest('hex');
 await c.query('ALTER TABLE pg_identity_meta ADD COLUMN IF NOT EXISTS key_path_digest text');
 await c.query('INSERT INTO pg_identity_meta(id,key_id,key_path_digest) VALUES(1,$1,$2) ON CONFLICT DO NOTHING',[keyId,pathId]);
 await c.query('UPDATE pg_identity_meta SET key_path_digest=$2 WHERE id=1 AND key_id=$1 AND key_path_digest IS NULL',[keyId,pathId]);
 await verifyIdentityKeyBoundary(c,key,keyFile);
}
export class PgIdentityStore {
  private closed = false;
  private constructor(
    private readonly store: PgEffectsPort,
    private readonly key: Buffer,
    private readonly keyFile: string,
  ) {}
  private assertOpen() {
    if (this.closed) throw Error('Identity store closed.');
  }
  static async open(store: PgEffectsPort, keyFile: string) {
    const key = await readPgIdentityKey(keyFile);
    try {
      await store.transaction(c=>initializeIdentityKey(c,key,keyFile));
      return new PgIdentityStore(store, key, keyFile);
    } catch (e) {
      key.fill(0);
      throw e;
    }
  }
  close() {
    this.closed = true;
    this.key.fill(0);
  }
  async putProvider(input: ProviderInput, expectedRevision: number) {
    this.assertOpen();
    validateProvider(input);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
      throw Error('Invalid provider revision.');
    return this.store.transaction(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':provider_authority',1))");
      if((await c.query("SELECT to_regclass('core_provider_heads') AS heads")).rows[0]?.heads)throw Error('Provider authority is active; use the Core provider repository.');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,1))', [
        'provider:' + input.id,
      ]);
      const current = (
        await c.query('SELECT COALESCE(MAX(revision),0)::int AS n FROM model_providers WHERE id=$1', [
          input.id,
        ])
      ).rows[0].n;
      if (current !== expectedRevision) throw Error('Provider revision conflict.');
      const row = {
        id: input.id,
        revision: current + 1,
        name: input.name,
        base_url: input.baseUrl,
        model: input.model,
      };
      const sealed = encrypt(this.key, row, input.apiKey);
      return publicProvider(
        (
          await c.query<ProviderRow>(
            'INSERT INTO model_providers(id,revision,name,base_url,model,envelope) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
            [row.id, row.revision, row.name, row.base_url, row.model, JSON.stringify(sealed)],
          )
        ).rows[0],
      );
    });
  }
  async createWorkspace(input: WorkspaceInput) {
    this.assertOpen();
    if (
      !safeId(input.workspaceId) ||
      !input.displayName.trim() ||
      !isAbsolute(input.workDir) ||
      typeof input.allowRead !== 'boolean'
    )
      throw Error('Invalid workspace.');
    const workDir = await realpath(input.workDir);
    await checkKeyPath(this.keyFile, workDir);
    return this.store.transaction(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':legacy_runtime_document',0))");
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':provider_authority',1))");
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || $1,1))', [
        'workspace:' + input.workspaceId,
      ]);
      const prior = (await c.query('SELECT 1 FROM workspace_registry WHERE id=$1', [input.workspaceId]))
        .rowCount;
      if (prior) throw Error('Workspace identity immutable; provision a new workspace.');
      if (
        (await c.query('SELECT 1 FROM threads WHERE workspace_id=$1 LIMIT 1', [input.workspaceId])).rowCount
      )
        throw Error('Existing workspace history requires explicit migration.');
      if((await c.query("SELECT to_regclass('core_provider_heads') AS heads")).rows[0]?.heads){
        const head=(await c.query('SELECT deleted FROM core_provider_heads WHERE id=$1',[input.providerId])).rows[0];
        if(!head||head.deleted)throw Error('Provider is no longer available for new workspace binding.');
      }
      const p = await provider(c, input.providerId, input.providerRevision),
        config = makeConfig(input.workspaceId, workDir, p, decrypt(this.key, p));
      await c.query('INSERT INTO workspace_registry(id,display_name,path) VALUES($1,$2,$3)', [
        input.workspaceId,
        input.displayName,
        workDir,
      ]);
      await c.query('INSERT INTO workspace_security_settings VALUES($1,$2)', [
        input.workspaceId,
        JSON.stringify(permissions(input.allowRead)),
      ]);
      await c.query('INSERT INTO runtime_config VALUES($1,$2,$3,$4)', [
        input.workspaceId,
        p.id,
        p.revision,
        fingerprint(config),
      ]);
      return input.workspaceId;
    });
  }
  async resolve(workspaceId: string) {
    this.assertOpen();
    const row = await this.store.transaction(async (c) => {
      const w = await joined(c, workspaceId);
      const p = await provider(c, w.provider_id, w.provider_revision);
      return { w, p };
    }, 'snapshot');
    await checkKeyPath(this.keyFile, row.w.path);
    if (canonicalSubmissionJson(row.w.permissions) !== canonicalSubmissionJson(permissions(true)))
      throw Error('Workspace policy denies runtime.');
    const config = makeConfig(workspaceId, row.w.path, row.p, decrypt(this.key, row.p));
    if (fingerprint(config) !== row.w.boundary) throw Error('Managed workspace boundary mismatch.');
    return config;
  }
}
export class PgIdentityReads {
  constructor(
    private readonly store: PgEffectsPort,
    private readonly id: string,
  ) {}
  async provider() {
    return this.store.transaction(async (c) => {
      const w = await joined(c, this.id);
      return publicProvider(await provider(c, w.provider_id, w.provider_revision));
    }, 'snapshot');
  }
  async registry(): Promise<WorkspaceRegistryEntry> {
    return this.store.transaction(async (c) => {
      const w = await joined(c, this.id);
      const active = (
        await c.query(
          "SELECT count(*)::int AS n FROM agent_tasks WHERE workspace_id=$1 AND status IN ('queued','running')",
          [this.id],
        )
      ).rows[0].n;
      return {
        workspaceId: w.id,
        displayName: w.display_name,
        path: w.path,
        deviceId: 'local',
        createdAt: w.created_at.toISOString(),
        updatedAt: w.created_at.toISOString(),
        defaultRuntimeId: 'pi-durable',
        health: { status: 'unknown', summary: 'Pilot identity only', issues: [] },
        activeTaskCount: active,
        recentTaskIds: [],
      };
    }, 'snapshot');
  }
  async summary(): Promise<WorkspaceSummary> {
    const r = await this.registry();
    const n = await this.store.transaction(
      async (c) =>
        (await c.query('SELECT count(*)::int AS n FROM threads WHERE workspace_id=$1', [this.id])).rows[0].n,
      'snapshot',
    );
    return {
      id: r.workspaceId,
      name: r.displayName,
      agentType: 'pi-durable',
      platforms: [],
      sessionsCount: n,
      heartbeatEnabled: false,
    };
  }
  async security(): Promise<WorkspaceSecuritySettings> {
    return this.store.transaction(async (c) => {
      const w = await joined(c, this.id);
      return {
        workspaceId: this.id,
        permissions: w.permissions,
        allowPaths: [],
        denyPaths: [],
        updatedAt: w.created_at.toISOString(),
        updatedBy: 'pilot',
      };
    }, 'snapshot');
  }
  async runtime(): Promise<RuntimeConfigState> {
    return this.store.transaction(async (c) => {
      const w = await joined(c, this.id);
      return {
        storage: 'postgres',
        databasePath: 'postgresql:private-schema',
        baseDir: w.path,
        config: {
          config_version: 4,
          projects: [
            {
              workspace_id: w.id,
              name: w.display_name,
              agent: {
                type: 'pi-durable',
                options: { provider_id: w.provider_id, provider_revision: w.provider_revision },
              },
              platforms: [],
            },
          ],
        },
        updatedAt: w.created_at.toISOString(),
      };
    }, 'snapshot');
  }
}
