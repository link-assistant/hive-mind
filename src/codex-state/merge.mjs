/** Three-way merge for stock Codex SQLite stores. Run in the parent only,
 * after the container stops. Values (including blobs and i64s) stay in SQL. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkDatabase, inspectSet, openDatabase, snapshot } from './sqlite.mjs';

import { checkSchemas, describeSchema, isIntegerColumn, match, qualified, quote, tables } from './schema.mjs';
import { mapLocalIds } from './local-ids.mjs';

const tempRef = table => qualified('temp', table);
const timestampField = fields => ['updated_at_ms', 'updated_at', 'created_at'].find(name => fields.includes(name)) || fields.find(name => /(?:^|_)(?:updated|modified|changed)_at(?:_(?:ms|ns))?$/iu.test(name)) || null;

const changedRows = (fields, hasBase) => (hasBase ? `NOT EXISTS (SELECT 1 FROM ${hasBase} b WHERE ${match(fields, 'b', 'f')})` : '1');

function deleteStaleRows(db, table, fields, keys, hasBase, source) {
  if (!hasBase) return;
  db.exec(`DELETE FROM ${qualified('main', table)} AS h WHERE EXISTS (
    SELECT 1 FROM ${hasBase} b
    WHERE ${match(fields, 'h', 'b')}
      AND NOT EXISTS (SELECT 1 FROM ${source} f WHERE ${match(keys, 'b', 'f')})
  )`);
}

function mergeRegularTable(db, table, shape, hasBase, source, keys = shape.pk, updateFields = null) {
  const fields = shape.columns.map(column => column.name);
  const mutable = updateFields ?? fields.filter(field => !keys.includes(field));
  deleteStaleRows(db, table, fields, keys, hasBase, source);
  if (mutable.length) {
    const time = timestampField(mutable);
    const assign = mutable.map(field => {
      const keep = [];
      if (hasBase) keep.push(`f.${quote(field)} IS b.${quote(field)}`);
      if (time) keep.push(`(h.${quote(time)} > f.${quote(time)}${hasBase ? ` AND h.${quote(field)} IS NOT b.${quote(field)}` : ''})`);
      return keep.length ? `${quote(field)}=CASE WHEN ${keep.join(' OR ')} THEN h.${quote(field)} ELSE f.${quote(field)} END` : `${quote(field)}=f.${quote(field)}`;
    });
    db.exec(`UPDATE ${qualified('main', table)} AS h SET ${assign.join(', ')}
      FROM ${source} f ${hasBase ? `LEFT JOIN ${hasBase} b ON ${match(keys, 'b', 'f')}` : ''}
      WHERE ${match(keys, 'h', 'f')} AND ${changedRows(fields, hasBase)}`);
  }
  db.exec(`INSERT INTO ${qualified('main', table)} (${fields.map(quote).join(', ')})
    SELECT ${fields.map(field => `f.${quote(field)}`).join(', ')} FROM ${source} f
    WHERE NOT EXISTS (SELECT 1 FROM ${qualified('main', table)} h WHERE ${match(keys, 'h', 'f')})
      AND ${changedRows(fields, hasBase)}`);
}

function mergeOrderedRows(db, table, shape, hasBase, source, config, alias) {
  const fields = shape.columns.map(column => column.name);
  const { slot, partition, initial } = config;
  const delta = changedRows(fields, hasBase);
  const time = timestampField(fields);
  deleteStaleRows(db, table, fields, shape.pk, hasBase, source);
  db.exec(`DELETE FROM ${qualified('main', table)} AS h WHERE EXISTS (
    SELECT 1 FROM ${source} f
    WHERE ${match(shape.pk, 'h', 'f')} AND ${delta}${time ? ` AND f.${quote(time)} >= h.${quote(time)}` : ''}
  )`);
  const taken = alias('taken');
  const reassigned = alias('reassigned');
  const values = fields.map(field => {
    if (field === slot) return `COALESCE(f.${quote(reassigned)}, f.${quote(field)})`;
    if (initial && field === initial) return `CASE WHEN f.${quote(reassigned)} IS NULL THEN f.${quote(field)} END`;
    return `f.${quote(field)}`;
  });
  const partitionBy = [...partition.map(field => `f.${quote(field)}`), `f.${quote(taken)}`].join(', ');
  db.exec(`WITH additions AS (
      SELECT f.*, EXISTS (
        SELECT 1 FROM ${qualified('main', table)} x
        WHERE ${match(partition, 'x', 'f')} AND x.${quote(slot)} = f.${quote(slot)}
      ) AS ${quote(taken)}
      FROM ${source} f
      WHERE ${delta} AND NOT EXISTS (SELECT 1 FROM ${qualified('main', table)} h WHERE ${match(shape.pk, 'h', 'f')})
    ), numbered AS (
      SELECT f.*, CASE WHEN f.${quote(taken)} THEN
        max(
          (SELECT max(x.${quote(slot)}) FROM ${qualified('main', table)} x WHERE ${match(partition, 'x', 'f')}),
          (SELECT max(x.${quote(slot)}) FROM ${source} x WHERE ${match(partition, 'x', 'f')})
        ) + row_number() OVER (PARTITION BY ${partitionBy} ORDER BY f.${quote(slot)})
      END AS ${quote(reassigned)}
      FROM additions f
    )
    INSERT INTO ${qualified('main', table)} (${fields.map(quote).join(', ')})
    SELECT ${values.join(', ')} FROM numbered f`);
}

function naturalIndex(shape) {
  if (shape.pk.length !== 1) return null;
  const candidates = shape.unique.filter(index => index.origin !== 'pk' && index.columns.length > 0 && !index.columns.some(column => shape.pk.includes(column)) && index.columns.every(column => !isIntegerColumn(shape.byName[column])));
  candidates.sort((left, right) => {
    const leftNotNull = left.columns.every(column => shape.byName[column].notnull) ? 0 : 1;
    const rightNotNull = right.columns.every(column => shape.byName[column].notnull) ? 0 : 1;
    return leftNotNull - rightNotNull || left.columns.join(',').localeCompare(right.columns.join(','));
  });
  return candidates[0] ?? null;
}

function orderedConfig(shape) {
  for (const index of shape.unique) {
    if (index.origin === 'pk' || index.columns.length < 2) continue;
    const slot = index.columns.at(-1);
    const partition = index.columns.slice(0, -1);
    if (shape.pk.includes(slot)) continue;
    if (!isIntegerColumn(shape.byName[slot])) continue;
    if (partition.some(column => isIntegerColumn(shape.byName[column]))) continue;
    return { slot, partition, initial: shape.byName.initial_state ? 'initial_state' : null };
  }
  return null;
}

// A history checkpoint describes an entire prefix of one durable rollout.
// Moving individual rows from a shorter projection can mix incompatible page
// ordinals or point past the items we kept. Install the longest changed prefix
// and its turns, items and realtime rows as a unit.
function projectionPlans(names, shapes) {
  const plans = [];
  for (const name of names) {
    const shape = shapes[name];
    if (shape.pk.length !== 1 || shape.byName.thread_id == null || !/\bTEXT\b/iu.test(shape.byName.thread_id.type || '')) continue;
    const offset = shape.columns.find(column => isIntegerColumn(column) && /^next_.*byte.*offset/iu.test(column.name)) || shape.columns.find(column => isIntegerColumn(column) && /^next_.*offset/iu.test(column.name)) || shape.columns.find(column => isIntegerColumn(column) && /offset/iu.test(column.name));
    if (!offset) continue;
    const members = names.filter(other => other !== name && shapes[other].byName.thread_id != null && shapes[other].columns.some(column => column.name !== 'thread_id' && isIntegerColumn(column) && /(?:ordinal|offset|page)/iu.test(column.name)));
    if (!members.length) continue;
    plans.push({ checkpoint: name, checkpointOffset: offset.name, members, group: [name, ...members] });
  }
  return plans;
}

function mergeProjection(db, plan, shapes, base, tempName) {
  const { checkpoint, checkpointOffset, members, group } = plan;
  const hasBase = base.includes(checkpoint);
  const fields = shapes[checkpoint].columns.map(column => column.name);
  const winners = tempRef(tempName);
  const source = qualified('incoming', checkpoint);
  db.exec(`CREATE TEMP TABLE ${quote(tempName)} (thread_id TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO ${winners} (thread_id)
    SELECT f.${quote('thread_id')} FROM ${source} f
    LEFT JOIN ${qualified('main', checkpoint)} h ON h.${quote('thread_id')} = f.${quote('thread_id')}
    WHERE ${changedRows(fields, hasBase && qualified('original', checkpoint))}
      AND (h.${quote('thread_id')} IS NULL OR f.${quote(checkpointOffset)} >= h.${quote(checkpointOffset)})`);
  if (hasBase) {
    db.exec(`INSERT OR IGNORE INTO ${winners} (thread_id)
      SELECT b.${quote('thread_id')} FROM ${qualified('original', checkpoint)} b
      JOIN ${qualified('main', checkpoint)} h ON ${match(fields, 'h', 'b')}
      WHERE NOT EXISTS (SELECT 1 FROM ${source} f WHERE f.${quote('thread_id')} = b.${quote('thread_id')})`);
  }
  for (const table of group) db.exec(`DELETE FROM ${qualified('main', table)} WHERE ${quote('thread_id')} IN (SELECT ${quote('thread_id')} FROM ${winners})`);
  for (const table of group) {
    if (!members.includes(table) && table !== checkpoint) continue;
    const tableFields = shapes[table].columns.map(column => column.name);
    db.exec(`INSERT INTO ${qualified('main', table)} (${tableFields.map(quote).join(', ')})
      SELECT ${tableFields.map(field => `f.${quote(field)}`).join(', ')} FROM ${qualified('incoming', table)} f
      WHERE f.${quote('thread_id')} IN (SELECT ${quote('thread_id')} FROM ${winners})`);
  }
}

function mergeTable(db, shape) {
  const { name, source, original: hasBase } = shape;
  const ordered = orderedConfig(shape);
  if (ordered) {
    const alias = suffix => {
      let candidate = `__hive_merge_${suffix}`;
      while (shape.byName[candidate]) candidate += '_';
      return candidate;
    };
    mergeOrderedRows(db, name, shape, hasBase, source, ordered, alias);
    return;
  }
  const natural = shape.natural;
  if (natural) {
    mergeRegularTable(
      db,
      name,
      shape,
      hasBase,
      source,
      natural.columns,
      shape.columns.map(column => column.name).filter(field => !natural.columns.includes(field) && !shape.pk.includes(field))
    );
    return;
  }
  mergeRegularTable(db, name, shape, hasBase, source);
}

function applyChanges(db, name, hasBase) {
  checkSchemas(db, name, hasBase);
  const names = tables(db, 'main').filter(table => table !== '_sqlx_migrations');
  const shapes = describeSchema(db, names);
  let counter = 0;
  const nextTemp = prefix => '__hive_merge_' + ++counter + '_' + prefix;
  const handled = new Set();
  for (const plan of projectionPlans(names, shapes)) {
    if (plan.group.some(table => handled.has(table))) throw new Error('Ambiguous Codex SQLite projection checkpoints.');
    mergeProjection(db, plan, shapes, hasBase ? names : [], nextTemp('winners'));
    for (const table of plan.group) handled.add(table);
  }
  const remaining = names.filter(table => !handled.has(table) && !shapes[table].triggerMaintained);
  for (const table of remaining) shapes[table].natural = naturalIndex(shapes[table]);
  mapLocalIds(db, remaining, shapes, hasBase, nextTemp);
  for (const table of remaining) mergeTable(db, shapes[table]);
}

export async function mergeDatabase({ name, sqlite, work, baseline, staging }) {
  const target = path.join(sqlite, name);
  const file = path.join(staging, name);
  const original = path.join(baseline, name);
  const previous = await inspectSet(original);
  if (previous.length && previous[0].suffix !== '') throw new Error('Incomplete Codex SQLite baseline.');
  await snapshot(path.join(work, name), file);
  const incoming = openDatabase(file);
  try {
    checkDatabase(incoming);
    if (!tables(incoming, 'main').length) throw new Error('Incomplete Codex database. No application tables found.');
    if (incoming.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid Codex database. A foreign key references a missing row.');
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
      db.prepare('ATTACH DATABASE ? AS original').run(previous.length ? original : ':memory:');
      const identities = path.join(baseline, '.' + name + '.ids');
      await inspectSet(identities);
      db.prepare('ATTACH DATABASE ? AS identity').run(identities);
      // A cascade could erase unrelated host rows added after launch. Apply
      // explicit task deltas only, then validate the entire graph at commit.
      db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
      try {
        applyChanges(db, name, previous.length > 0);
        if (db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Codex SQLite merge would break a foreign key.');
        checkDatabase(db);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Closing the connection rolls back as well.
        }
        throw error;
      }
    } finally {
      db.close();
    }
  }
  // An interrupted batch or resumed container replays only subsequent edits.
  await fs.rename(file, original);
}
