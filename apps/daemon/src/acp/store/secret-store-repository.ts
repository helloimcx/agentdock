import type { DatabaseSync } from 'node:sqlite';

export type SecretState = 'active' | 'deleted';

export interface SecretMetadataRecord {
  id: string;
  ref: string;
  purpose: string;
  ownerId: string | null;
  version: number;
  keyVersion: number;
  metadataJson: string;
  state: SecretState;
  createdAt: string;
  updatedAt: string;
}

export interface SecretRecord extends SecretMetadataRecord {
  nonce: Uint8Array | null;
  ciphertext: Uint8Array | null;
  tag: Uint8Array | null;
}

export interface SecretInsertInput {
  id: string;
  ref: string;
  purpose: string;
  ownerId: string | null;
  keyVersion: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
  metadataJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecretPayloadUpdateInput {
  keyVersion: number;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
  updatedAt: string;
}

export interface SecretListQuery {
  purpose: string;
  ownerId?: string;
  state?: SecretState;
}

type RawSecretRow = {
  id: string;
  ref: string;
  purpose: string;
  owner_id: string | null;
  version: number;
  key_version: number;
  nonce: Uint8Array | null;
  ciphertext: Uint8Array | null;
  tag: Uint8Array | null;
  metadata_json: string;
  state: string;
  created_at: string;
  updated_at: string;
};

type RawSecretMetadataRow = Omit<RawSecretRow, 'nonce' | 'ciphertext' | 'tag'>;

const METADATA_COLUMNS = 'id, ref, purpose, owner_id, version, key_version, metadata_json, state, created_at, updated_at';

export class SecretStoreRepository {
  constructor(private readonly db: DatabaseSync) {}

  findByRef(ref: string): SecretRecord | undefined {
    const row = this.db.prepare(`
      SELECT id, ref, purpose, owner_id, version, key_version, nonce, ciphertext, tag, metadata_json, state, created_at, updated_at
      FROM secrets
      WHERE ref = ?
    `).get(ref) as RawSecretRow | undefined;
    return row ? toSecretRecord(row) : undefined;
  }

  findMetadataByRef(ref: string): SecretMetadataRecord | undefined {
    const row = this.db.prepare(`
      SELECT ${METADATA_COLUMNS}
      FROM secrets
      WHERE ref = ?
    `).get(ref) as RawSecretMetadataRow | undefined;
    return row ? toMetadataRecord(row) : undefined;
  }

  listMetadata(query: SecretListQuery): SecretMetadataRecord[] {
    const predicates = ['purpose = ?'];
    const params: Array<string | number> = [query.purpose];
    if (query.ownerId !== undefined) {
      predicates.push('owner_id = ?');
      params.push(query.ownerId);
    }
    if (query.state !== undefined) {
      predicates.push('state = ?');
      params.push(query.state);
    }
    const rows = this.db.prepare(`
      SELECT ${METADATA_COLUMNS}
      FROM secrets
      WHERE ${predicates.join(' AND ')}
      ORDER BY created_at ASC, ref ASC
    `).all(...params) as RawSecretMetadataRow[];
    return rows.map(toMetadataRecord);
  }

  insert(input: SecretInsertInput): void {
    this.db.prepare(`
      INSERT INTO secrets (
        id, ref, purpose, owner_id, version, key_version, nonce, ciphertext, tag,
        metadata_json, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      input.id,
      input.ref,
      input.purpose,
      input.ownerId,
      input.keyVersion,
      input.nonce,
      input.ciphertext,
      input.tag,
      input.metadataJson,
      input.createdAt,
      input.updatedAt,
    );
  }

  replaceTombstone(ref: string, input: SecretInsertInput): boolean {
    const result = this.db.prepare(`
      UPDATE secrets
      SET id = ?, purpose = ?, owner_id = ?, version = version + 1, key_version = ?,
          nonce = ?, ciphertext = ?, tag = ?, metadata_json = ?, state = 'active',
          created_at = ?, updated_at = ?
      WHERE ref = ? AND state = 'deleted'
    `).run(
      input.id,
      input.purpose,
      input.ownerId,
      input.keyVersion,
      input.nonce,
      input.ciphertext,
      input.tag,
      input.metadataJson,
      input.createdAt,
      input.updatedAt,
      ref,
    );
    return Number(result.changes) === 1;
  }

  updatePayload(id: string, expectedVersion: number, input: SecretPayloadUpdateInput): boolean {
    const result = this.db.prepare(`
      UPDATE secrets
      SET version = version + 1, key_version = ?, nonce = ?, ciphertext = ?, tag = ?, updated_at = ?
      WHERE id = ? AND version = ? AND state = 'active'
    `).run(
      input.keyVersion,
      input.nonce,
      input.ciphertext,
      input.tag,
      input.updatedAt,
      id,
      expectedVersion,
    );
    return Number(result.changes) === 1;
  }

  tombstone(ref: string, expectedVersion: number, updatedAt: string): boolean {
    const result = this.db.prepare(`
      UPDATE secrets
      SET version = version + 1, nonce = NULL, ciphertext = NULL, tag = NULL, state = 'deleted', updated_at = ?
      WHERE ref = ? AND version = ? AND state = 'active'
    `).run(updatedAt, ref, expectedVersion);
    return Number(result.changes) === 1;
  }
}

function toSecretRecord(row: RawSecretRow): SecretRecord {
  return {
    ...toMetadataRecord(row),
    nonce: toBlob(row.nonce),
    ciphertext: toBlob(row.ciphertext),
    tag: toBlob(row.tag),
  };
}

function toMetadataRecord(row: RawSecretMetadataRow): SecretMetadataRecord {
  return {
    id: row.id,
    ref: row.ref,
    purpose: row.purpose,
    ownerId: row.owner_id,
    version: Number(row.version),
    keyVersion: Number(row.key_version),
    metadataJson: row.metadata_json,
    state: toState(row.state),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toBlob(value: Uint8Array | null): Uint8Array | null {
  if (value === null) return null;
  if (!(value instanceof Uint8Array)) {
    throw new Error('Stored secret payload is invalid.');
  }
  return value;
}

function toState(value: string): SecretState {
  if (value === 'active' || value === 'deleted') return value;
  throw new Error('Stored secret state is invalid.');
}
