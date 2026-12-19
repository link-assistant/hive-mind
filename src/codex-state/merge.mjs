/** Three-way merge for stock Codex SQLite stores. Run in the parent only,
 * after the container stops. Values (including blobs and i64s) stay in SQL. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkDatabase, inspectSet, openDatabase, snapshot } from './sqlite.mjs';

const quote = name => '"' + name.replaceAll('"', '""') + '"';
const match = (fields, left, right) => fields.map(field => `${left}.${quote(field)} IS ${right}.${quote(field)}`).join(' AND ');
const tables = (db, schema) =>
  db
    .prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name`)
    .all()
    .map(row => row.name);
const columns = (db, schema, table) => db.prepare(`SELECT name,pk FROM pragma_table_info(?, '${schema}')`).all(table);
const changed = (table, fields, hasBase) => (hasBase ? `NOT EXISTS (SELECT 1 FROM original.${table} b WHERE ${match(fields, 'b', 'f')})` : '1');

// A history checkpoint describes an entire prefix of one durable rollout.
// Moving individual rows from a shorter projection can mix incompatible page
// ordinals or point past the items we kept. Install the longest changed prefix
// and its turns, items and realtime rows as a unit.
function mergeProjections(db, names, base) {
  const state = 'thread_history_projection_state';
  if (!names.includes(state)) return [];
  const group = [state, 'thread_turns', 'thread_items', 'thread_realtime_items'].filter(name => names.includes(name));
  const fields = columns(db, 'main', state).map(c => c.name);
  db.exec(`CREATE TEMP TABLE winners(thread_id TEXT PRIMARY KEY);
    INSERT INTO winners SELECT f.thread_id FROM incoming.${state} f
    LEFT JOIN main.${state} h USING(thread_id)
    WHERE ${changed(state, fields, base.includes(state))}
      AND (h.thread_id IS NULL OR f.next_rollout_byte_offset >= h.next_rollout_byte_offset)`);
  if (base.includes(state)) {
    db.exec(`INSERT INTO winners SELECT b.thread_id FROM original.${state} b
      JOIN main.${state} h ON ${match(fields, 'h', 'b')}
      WHERE NOT EXISTS (SELECT 1 FROM incoming.${state} f WHERE f.thread_id=b.thread_id)`);
  }
  for (const table of group) db.exec(`DELETE FROM main.${table} WHERE thread_id IN winners`);
  for (const table of group) db.exec(`INSERT INTO main.${table} SELECT * FROM incoming.${table} WHERE thread_id IN winners`);
  return group;
}

// turn_metadata uses local integer IDs. Rejoin by the durable rollout + turn
// key before mapping child facts so simultaneous inserts cannot cross-link.
function mergeTurnMetadata(db, hasBase) {
  const delta = changed(
    'turns',
    columns(db, 'main', 'turns').map(c => c.name),
    hasBase
  );
  db.exec(`INSERT INTO main.turns(rollout,turn_id,position,final_agent_ordinal)
    SELECT rollout,turn_id,position,final_agent_ordinal FROM incoming.turns f WHERE ${delta}
    ON CONFLICT(rollout,turn_id) DO UPDATE SET position=excluded.position, final_agent_ordinal=excluded.final_agent_ordinal;
    INSERT INTO main.facts(turn,ordinal,fact_index,item_id,payload)
    SELECT h.id,f.ordinal,f.fact_index,f.item_id,f.payload FROM incoming.facts f
    JOIN incoming.turns t ON t.id=f.turn JOIN main.turns h USING(rollout,turn_id)
    WHERE ${changed(
      'facts',
      columns(db, 'main', 'facts').map(c => c.name),
      hasBase
    )}
    ON CONFLICT(turn,ordinal,fact_index) DO UPDATE SET item_id=excluded.item_id,payload=excluded.payload`);
  if (hasBase) {
    db.exec(`DELETE FROM main.facts AS h WHERE EXISTS (
      SELECT 1 FROM original.facts b WHERE b.turn=h.turn AND b.ordinal=h.ordinal AND b.fact_index=h.fact_index
      AND b.item_id IS h.item_id AND b.payload IS h.payload
      AND NOT EXISTS (SELECT 1 FROM incoming.facts f WHERE f.turn=b.turn AND f.ordinal=b.ordinal AND f.fact_index=b.fact_index));
      DELETE FROM main.turns AS h WHERE EXISTS (
      SELECT 1 FROM original.turns b WHERE b.id=h.id AND b.rollout=h.rollout AND b.turn_id=h.turn_id
      AND NOT EXISTS (SELECT 1 FROM incoming.turns f WHERE f.id=b.id))`);
  }
}

function mergeTable(db, name, hasBase) {
  const table = quote(name);
  const info = columns(db, 'main', name);
  const keys = info.filter(c => c.pk).map(c => c.name);
  if (!keys.length) throw new Error(`Missing primary key in Codex SQLite table ${name}.`);
  const fields = info.map(c => c.name);
  const values = fields.filter(field => !keys.includes(field));
  if (hasBase) {
    // Deletion requires an unchanged predecessor. A concurrent update wins.
    db.exec(`DELETE FROM main.${table} AS h WHERE EXISTS (SELECT 1 FROM original.${table} b
      WHERE ${match(fields, 'h', 'b')} AND NOT EXISTS (SELECT 1 FROM incoming.${table} f WHERE ${match(keys, 'b', 'f')}))`);
  }
  if (name === 'logs') {
    // Append-only IDs are local to the fork. Allocate them on the host.
    const list = values.map(quote).join(',');
    db.exec(`INSERT INTO main.logs(${list}) SELECT ${list} FROM incoming.logs f WHERE ${changed(table, fields, hasBase)}`);
    return;
  }
  if (values.length && name !== '_sqlx_migrations') {
    // Merge unrelated field edits. Conflicting edits use the newer stock
    // timestamp, or the last completed merge when no timestamp exists.
    const time = ['updated_at_ms', 'updated_at'].find(col => values.includes(col));
    const assign = values.map(quote).map(col => (hasBase ? `${col}=CASE WHEN f.${col} IS b.${col} THEN h.${col} ELSE f.${col} END` : `${col}=f.${col}`));
    db.exec(`UPDATE main.${table} AS h SET ${assign.join(',')}
      FROM incoming.${table} f ${hasBase ? `LEFT JOIN original.${table} b ON ${match(keys, 'b', 'f')}` : ''}
      WHERE ${match(keys, 'h', 'f')} AND ${changed(table, fields, hasBase)}
      ${time ? `AND (h.${time} IS NULL OR f.${time} >= h.${time})` : ''}`);
  }
  db.exec(`INSERT INTO main.${table} SELECT f.* FROM incoming.${table} f
    WHERE NOT EXISTS (SELECT 1 FROM main.${table} h WHERE ${match(keys, 'h', 'f')}) AND ${changed(table, fields, hasBase)}
    ON CONFLICT DO NOTHING`);
}

function applyChanges(db, name) {
  const names = tables(db, 'incoming');
  const base = tables(db, 'original');
  const canonical = tables(db, 'main');
  for (const table of names) {
    const schema = JSON.stringify(columns(db, 'main', table));
    if (!canonical.includes(table) || ['incoming', ...(base.includes(table) ? ['original'] : [])].some(side => JSON.stringify(columns(db, side, table)) !== schema)) {
      throw new Error('Incompatible Codex schemas. Run the same stock Codex migration in both directories before retrying.');
    }
  }
  if (/^turn_metadata_/.test(name) && names.includes('turns') && names.includes('facts')) return mergeTurnMetadata(db, base.includes('turns'));
  const projected = mergeProjections(db, names, base);
  for (const table of names) {
    // queued_items triggers generate monotonically increasing host revisions.
    if (projected.includes(table) || table === 'queued_thread_revisions') continue;
    mergeTable(db, table, base.includes(table));
  }
}

export async function mergeDatabase({ name, sqlite, work, baseline, staging }) {
  const target = path.join(sqlite, name);
  const file = path.join(staging, name);
  const original = path.join(baseline, name);
  await snapshot(path.join(work, name), file);
  const incoming = openDatabase(file);
  try {
    checkDatabase(incoming);
  } finally {
    incoming.close();
  }
  const current = await inspectSet(target);
  if (!current.length) {
    // A first run (including recovery) has no schema to merge into. Publish
    // only a complete SQLite backup, without replacing a racing creator.
    const publish = path.join(staging, 'publish');
    await fs.copyFile(file, publish);
    await fs.link(publish, target);
    await fs.unlink(publish);
  } else {
    if (current[0].suffix !== '') throw new Error('Refusing to overwrite orphaned SQLite sidecars.');
    const db = openDatabase(target, false);
    try {
      db.prepare('ATTACH DATABASE ? AS incoming').run(file);
      db.prepare('ATTACH DATABASE ? AS original').run((await inspectSet(original)).length ? original : ':memory:');
      db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
      applyChanges(db, name);
      checkDatabase(db);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }
  // An interrupted batch or resumed container replays only subsequent edits.
  await fs.rename(file, original);
}
