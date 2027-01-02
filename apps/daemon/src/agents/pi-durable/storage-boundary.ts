import { lstat, readFile, writeFile } from 'node:fs/promises';

/** Do not mistake a dangling symlink or a permissions error for absent state. */
export async function storagePathExists(file: string): Promise<boolean> {
  try { await lstat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function assertNoSqliteState(databasePaths: string[]): Promise<void> {
  for (const path of databasePaths) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      if (await storagePathExists(path+suffix))
        throw Error('Existing SQLite state requires an explicit migration before PostgreSQL can be selected.');
    }
  }
}

/** Verify any prior marker without treating corrupt, inaccessible or dangling state as a fresh target. */
export async function checkStorageIdentity(file: string, identity: string, required=false): Promise<void> {
  if (!required && !await storagePathExists(file)) return;
  const stat=await lstat(file);
  if (!stat.isFile() || stat.size>128 || (await readFile(file,'utf8')).trim()!==identity)
    throw Error('PostgreSQL storage identity changed; explicit migration is required.');
}

/** Pin a first-start target before connecting. Keep the marker even when initialization fails. */
export async function bindStorageIdentity(file: string, identity: string): Promise<void> {
  try { await writeFile(file,identity+'\n',{mode:0o600,flag:'wx',flush:true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
    // Another owner may have bound it; an existing marker must exactly match.
    await checkStorageIdentity(file,identity,true);
  }
}
