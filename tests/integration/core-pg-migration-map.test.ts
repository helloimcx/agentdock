import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalCoreAcpStore } from '../../apps/daemon/src/acp/local-core-acp-store.js';

type Column = { name: string; type: string; notNull: boolean; pkOrdinal: number };
interface TableMapping {
  source: string;
  domain: string;
  classification: string;
  target: string;
  sourceColumns: Column[];
  rule: string;
}
interface Drift {
  table: string;
  productionOnly: string[];
  repositoryOnly: string[];
  definitionDifferences: Column[];
  productionOrder: string[];
  repositoryOrder: string[];
}
test('production schema-only migration matrix covers current SQLite tables and known column drift explicitly', () => {
  const map = JSON.parse(readFileSync('docs/migration/core-pg-table-map.json', 'utf8')) as {
    sourceTableCount: number;
    tables: TableMapping[];
    knownSchemaDrift: Drift[];
  };
  const dir = mkdtempSync(join(tmpdir(), 'ad-pg-map-'));
  const store = new LocalCoreAcpStore(dir);
  const db = new DatabaseSync(join(dir, 'runtime', 'local-core.db'), { readOnly: true });
  try {
    const actual = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    const source = map.tables.map((t) => t.source);
    assert.equal(new Set(source).size, map.sourceTableCount);
    assert.deepEqual([...source].sort(), actual);
    const coverage = Object.fromEntries(
      ['terminal_fixture_import', 'pilot_contract_only', 'not_implemented', 'derived_rebuild'].map((s) => [
        s,
        map.tables.filter((t) => t.classification === s).length,
      ]),
    );
    assert.deepEqual(coverage, {
      terminal_fixture_import: 7,
      pilot_contract_only: 26,
      not_implemented: 21,
      derived_rebuild: 6,
    });
    assert.equal(
      map.tables.reduce((n, t) => n + t.sourceColumns.length, 0),
      500,
    );
    const drift: Drift[] = [];
    for (const t of map.tables) {
      assert.ok(t.target && t.rule && t.domain);
      assert.match(t.source, /^[a-z_]+$/);
      const cols = db
        .prepare('PRAGMA table_info("' + t.source + '")')
        .all()
        .map((c) => ({
          name: String(c.name),
          type: String(c.type),
          notNull: !!c.notnull,
          pkOrdinal: Number(c.pk),
        }));
      if (JSON.stringify(cols) === JSON.stringify(t.sourceColumns)) continue;
      drift.push({
        table: t.source,
        productionOnly: t.sourceColumns
          .filter((c) => !cols.some((d) => d.name === c.name))
          .map((c) => c.name),
        repositoryOnly: cols
          .filter((c) => !t.sourceColumns.some((d) => d.name === c.name))
          .map((c) => c.name),
        definitionDifferences: cols.filter((c) => {
          const d = t.sourceColumns.find((d) => d.name === c.name);
          return d && JSON.stringify(c) !== JSON.stringify(d);
        }),
        productionOrder: t.sourceColumns.map((c) => c.name),
        repositoryOrder: cols.map((c) => c.name),
      });
    }
    assert.deepEqual(drift, map.knownSchemaDrift);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
