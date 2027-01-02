import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export function postgresStorageIdentity(host:string,port:number,database:string,schema:string):string {
  return createHash('sha256').update(JSON.stringify({host,port,database,schema})).digest('hex');
}
export interface PostgresStorageTarget {identity:string;user:string}

/** Phase-one local database only; remote database transport is a separate design. */
export async function readPostgresConfig(file: unknown) {
  try {
    if (typeof file !== 'string' || !isAbsolute(file)) throw new Error();
    const stat=await lstat(file);
    if (process.platform==='win32' || !stat.isFile() || stat.size>8192 || (stat.mode&0o077)!==0 || stat.uid!==process.getuid?.()) throw new Error();
    const raw:unknown=JSON.parse(await readFile(file,'utf8'));
    if (!raw || typeof raw!=='object' || Array.isArray(raw)) throw new Error();
    const v=raw as Record<string,unknown>;
    if (Object.keys(v).some(k=>!['host','port','database','user','password','schema'].includes(k))) throw new Error();
    const {host,port,database,user,password,schema}=v;
    const ident=(x:unknown):x is string=>typeof x==='string'&&/^[a-z_][a-z0-9_]{0,62}$/.test(x);
    if ((host!=='127.0.0.1'&&host!=='::1') || typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535||!ident(database)||!ident(user)||!ident(schema)||schema==='public'||schema==='information_schema'||schema.startsWith('pg_')||typeof password!=='string'||password.length===0) throw new Error();
    const identity=postgresStorageIdentity(host,port,database,schema);
    return {identity,schema,config:{host,port,database,user,password,options:`-c search_path=${schema}`,max:1,connectionTimeoutMillis:5000,statement_timeout:30000}};
  } catch {throw new Error('Invalid PostgreSQL configuration: a private absolute-path JSON file with loopback host, port, database, user, password and dedicated schema is required.');}
}
