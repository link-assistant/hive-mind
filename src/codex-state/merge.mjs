/** Three-way merge for stock Codex SQLite stores. Run in the parent only,
 * after the container stops. Values (including blobs and i64s) stay in SQL. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkDatabase, inspectSet, openDatabase, snapshot } from './sqlite.mjs';

const quote = name => '"' + name.replaceAll('"', '""') + '"';
const qualified = (schema, table) => `${schema}.${quote(table)}`;
const tempRef = table => `temp.${quote(table)}`;
const match = (fields, left, right) => fields.map(field => `${left}.${quote(field)} IS ${right}.${quote(field)}`).join(' AND ');
const tables = (db, schema) =>
  db
    .prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name`)
    .all()
    .map(row => row.name);
const columnInfo = (db, schema, table) =>
  db
    .prepare(`SELECT name,type,"notnull",dflt_value,pk FROM pragma_table_info(?, '${schema}') ORDER BY cid`)
    .all(table)
    .map(row => ({ ...row }));
const isIntegerColumn = column => /\bINT(?:EGER)?\b/iu.test(column?.type || '');
const timestampField = fields => ['updated_at_ms', 'updated_at', 'created_at'].find(name => fields.includes(name)) || fields.find(name => /(?:^|_)(?:updated|modified|changed)_at(?:_(?:ms|ns))?$/iu.test(name)) || null;

function uniqueIndexes(db, schema, table) {
  const rows = db.prepare(`SELECT name, "unique", origin, partial FROM pragma_index_list(?, '${schema}') ORDER BY name`).all(table);
  const result = [];
  for (const row of rows) {
    if (!row.unique || row.partial) continue;
    const columns = db
      .prepare(`SELECT name FROM pragma_index_info(?, '${schema}') ORDER BY seqno`)
      .all(row.name)
      .map(entry => entry.name);
    if (columns.some(name => name == null)) continue;
    result.push({ name: row.name, origin: row.origin, columns });
  }
  return result;
}

function foreignKeys(db, schema, table) {
  const rows = db.prepare(`SELECT id,seq,"table" AS targetTable,"from" AS fromColumn,"to" AS toColumn,on_update AS onUpdate,on_delete AS onDelete,match FROM pragma_foreign_key_list(?, '${schema}') ORDER BY id,seq`).all(table);
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.id)) {
      grouped.set(row.id, { table: row.targetTable, from: [], to: [], onUpdate: row.onUpdate, onDelete: row.onDelete, match: row.match });
    }
    const entry = grouped.get(row.id);
    entry.from.push(row.fromColumn);
    entry.to.push(row.toColumn);
  }
  return [...grouped.values()];
}

function describeTable(db, schema, table, tableSql, triggers) {
  const columns = columnInfo(db, schema, table);
  if (!columns.length) return null;
  const pk = columns
    .filter(column => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map(column => column.name);
  const unique = uniqueIndexes(db, schema, table);
  const keys = foreignKeys(db, schema, table);
  const shape = {
    name: table,
    sql: tableSql || '',
    columns,
    byName: Object.fromEntries(columns.map(column => [column.name, column])),
    pk,
    unique,
    foreignKeys: keys,
    autoIncrement: pk.length === 1 && /\bAUTOINCREMENT\b/iu.test(tableSql || ''),
    triggerMaintained: false,
  };
  shape.triggerMaintained =
    shape.autoIncrement &&
    triggers.some(trigger => {
      if (trigger.table === table || !trigger.sql) return false;
      const escaped = table.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const writes = new RegExp(`\\b(?:insert(?:\\s+or\\s+\\w+)?\\s+into|update(?:\\s+or\\s+\\w+)?|delete\\s+from)\\s+(?:main\\.)?["\`\\[]?${escaped}["\`\\]]?(?![\\w$])`, 'iu');
      return writes.test(trigger.sql);
    });
  return shape;
}

function schemaDifference(host, task) {
  if (JSON.stringify(host.columns.map(column => [column.name, column.type, Boolean(column.notnull), column.dflt_value, column.pk])) !== JSON.stringify(task.columns.map(column => [column.name, column.type, Boolean(column.notnull), column.dflt_value, column.pk]))) return 'column definitions differ';
  if (JSON.stringify(host.unique.map(index => [index.origin, index.columns]).sort()) !== JSON.stringify(task.unique.map(index => [index.origin, index.columns]).sort())) return 'unique constraints differ';
  if (JSON.stringify(host.foreignKeys.map(key => [key.table, key.from, key.to, key.onUpdate, key.onDelete, key.match]).sort()) !== JSON.stringify(task.foreignKeys.map(key => [key.table, key.from, key.to, key.onUpdate, key.onDelete, key.match]).sort())) return 'foreign keys differ';
  return null;
}

const changedRows = (table, fields, hasBase) => (hasBase ? `NOT EXISTS (SELECT 1 FROM ${qualified('original', table)} b WHERE ${match(fields, 'b', 'f')})` : '1');

function deleteStaleRows(db, table, fields, keys, hasBase, source) {
  if (!hasBase) return;
  db.exec(`DELETE FROM ${qualified('main', table)} AS h WHERE EXISTS (
    SELECT 1 FROM ${qualified('original', table)} b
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
      FROM ${source} f ${hasBase ? `LEFT JOIN ${qualified('original', table)} b ON ${match(keys, 'b', 'f')}` : ''}
      WHERE ${match(keys, 'h', 'f')} AND ${changedRows(table, fields, hasBase)}`);
  }
  db.exec(`INSERT INTO ${qualified('main', table)} (${fields.map(quote).join(', ')})
    SELECT ${fields.map(field => `f.${quote(field)}`).join(', ')} FROM ${source} f
    WHERE NOT EXISTS (SELECT 1 FROM ${qualified('main', table)} h WHERE ${match(keys, 'h', 'f')})
      AND ${changedRows(table, fields, hasBase)}`);
}

function mergeAppendTable(db, table, shape, hasBase, source) {
  const fields = shape.columns.map(column => column.name);
  const insertFields = fields.filter(field => !shape.pk.includes(field));
  deleteStaleRows(db, table, fields, shape.pk, hasBase, source);
  const list = insertFields.map(quote).join(', ');
  db.exec(`INSERT INTO ${qualified('main', table)} (${list})
    SELECT ${insertFields.map(field => `f.${quote(field)}`).join(', ')} FROM ${source} f
    WHERE ${changedRows(table, fields, hasBase)}`);
}

function mergeOrderedRows(db, table, shape, hasBase, source, config, alias) {
  const fields = shape.columns.map(column => column.name);
  const { slot, partition, initial } = config;
  const delta = changedRows(table, fields, hasBase);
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
    WHERE ${changedRows(checkpoint, fields, hasBase)}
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

function triggerDefinitions(db) {
  return db
    .prepare('SELECT tbl_name AS "table", sql FROM main.sqlite_schema WHERE type=\'trigger\'')
    .all()
    .map(row => ({ table: row.table, sql: row.sql }));
}

function attachFkRemap(shape, localParents) {
  const remaps = [];
  for (const key of shape.foreignKeys) {
    if (key.from.length !== 1 || key.to.length !== 1) continue;
    const parent = localParents.get(key.table);
    if (!parent) continue;
    if (key.to[0] != null && key.to[0] !== parent.pk) continue;
    remaps.push({ column: key.from[0], parent: parent.name });
  }
  return remaps;
}

function createMappedSource(db, shape, fromSource, tempName, remaps, maps, pkMap = null) {
  const fields = shape.columns.map(column => column.name);
  const joins = [];
  const mapped = new Map();
  if (pkMap) joins.push(`JOIN ${pkMap} p ON f.${quote(shape.pk[0])} = p.source_id`);
  if (pkMap) mapped.set(shape.pk[0], 'p.target_id');
  remaps.forEach((remap, index) => {
    const alias = `m${index}`;
    joins.push(`JOIN ${remap.map} ${alias} ON f.${quote(remap.column)} = ${alias}.source_id`);
    mapped.set(remap.column, `${alias}.target_id`);
  });
  const select = fields.map(field => {
    if (mapped.has(field)) return `${mapped.get(field)} AS ${quote(field)}`;
    return `f.${quote(field)} AS ${quote(field)}`;
  });
  db.exec(`CREATE TEMP TABLE ${quote(tempName)} AS SELECT ${select.join(', ')} FROM ${fromSource} f ${joins.join(' ')}`);
  return tempRef(tempName);
}

function mergeLocalIdGraphs(db, names, shapes, base, handled, nextTemp) {
  const remaining = names.filter(name => !handled.has(name));
  const parents = new Map();
  for (const name of remaining) {
    const shape = shapes[name];
    if (shape.pk.length !== 1 || shape.autoIncrement || !isIntegerColumn(shape.byName[shape.pk[0]])) continue;
    const natural = naturalIndex(shape);
    if (!natural) continue;
    const hasChildren = remaining.some(child => child !== name && shapes[child].foreignKeys.some(key => key.table === name && key.from.length === 1 && key.to.length === 1 && (key.to[0] == null || key.to[0] === shape.pk[0])));
    if (!hasChildren) continue;
    parents.set(name, { name, shape, natural, pk: shape.pk[0], remaps: attachFkRemap(shape, parents) });
  }
  // Recompute parent references after collecting every local parent.
  for (const parent of parents.values()) parent.remaps = attachFkRemap(parent.shape, parents);
  if (!parents.size) return;

  const edges = new Map([...parents.keys()].map(name => [name, new Set()]));
  const indegree = new Map([...parents.keys()].map(name => [name, 0]));
  for (const parent of parents.values()) {
    for (const remap of parent.remaps) {
      if (remap.parent === parent.name) throw new Error('Unsupported recursive local IDs in Codex SQLite schema.');
      const children = edges.get(remap.parent);
      if (children && !children.has(parent.name)) {
        children.add(parent.name);
        indegree.set(parent.name, indegree.get(parent.name) + 1);
      }
    }
  }
  const queue = [...parents.keys()].filter(name => indegree.get(name) === 0).sort();
  const order = [];
  while (queue.length) {
    const name = queue.shift();
    order.push(name);
    for (const child of [...(edges.get(name) || [])].sort()) {
      indegree.set(child, indegree.get(child) - 1);
      if (indegree.get(child) === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }
  if (order.length !== parents.size) throw new Error('Unsupported cyclic local IDs in Codex SQLite schema.');

  const mappedSources = new Map();
  const mapRefs = new Map();
  for (const name of order) {
    const parent = parents.get(name);
    const sourceName = parent.remaps.length ? nextTemp(`source_${name}`) : null;
    const source = sourceName
      ? createMappedSource(
          db,
          parent.shape,
          qualified('incoming', name),
          sourceName,
          parent.remaps.map(remap => ({ column: remap.column, map: mapRefs.get(remap.parent) })),
          mapRefs
        )
      : qualified('incoming', name);
    const fields = parent.shape.columns.map(column => column.name);
    const insertFields = fields.filter(field => field !== parent.pk);
    db.exec(`INSERT INTO ${qualified('main', name)} (${insertFields.map(quote).join(', ')})
      SELECT ${insertFields.map(field => `f.${quote(field)}`).join(', ')} FROM ${source} f
      WHERE NOT EXISTS (SELECT 1 FROM ${qualified('main', name)} h WHERE ${match(parent.natural.columns, 'h', 'f')})`);
    const mapName = nextTemp(`map_${name}`);
    db.exec(`CREATE TEMP TABLE ${quote(mapName)} AS
      SELECT f.${quote(parent.pk)} AS source_id, h.${quote(parent.pk)} AS target_id
      FROM ${source} f JOIN ${qualified('main', name)} h ON ${match(parent.natural.columns, 'h', 'f')}`);
    const sourceCount = db.prepare(`SELECT count(*) AS count FROM ${source}`).get().count;
    const mappedCount = db.prepare(`SELECT count(*) AS count FROM ${tempRef(mapName)}`).get().count;
    if (sourceCount !== mappedCount) throw new Error(`Unsupported nullable or conflicting natural key in Codex SQLite table ${name}.`);
    mapRefs.set(name, tempRef(mapName));
    const mappedName = nextTemp(`mapped_${name}`);
    mappedSources.set(name, createMappedSource(db, parent.shape, source, mappedName, [], mapRefs, tempRef(mapName)));
  }

  // Children that are not local-ID parents themselves only need their FK
  // columns remapped; regular table rules then see stable host IDs.
  for (const name of remaining) {
    if (parents.has(name) || handled.has(name)) continue;
    const shape = shapes[name];
    const remaps = attachFkRemap(shape, parents);
    if (!remaps.length) continue;
    const tempName = nextTemp(`child_${name}`);
    const source = createMappedSource(
      db,
      shape,
      qualified('incoming', name),
      tempName,
      remaps.map(remap => ({ column: remap.column, map: mapRefs.get(remap.parent) })),
      mapRefs
    );
    mergeTable(db, { shapes, nextTemp }, name, source, base.includes(name));
    handled.add(name);
  }

  for (const name of order.toReversed()) {
    mergeRegularTable(
      db,
      name,
      shapes[name],
      base.includes(name),
      mappedSources.get(name),
      shapes[name].pk,
      shapes[name].columns.map(column => column.name).filter(field => field !== shapes[name].pk[0])
    );
  }
  for (const name of parents.keys()) handled.add(name);
}

function mergeTable(db, context, name, source, hasBase) {
  const shape = context.shapes[name];
  if (shape.triggerMaintained) return;
  if (shape.autoIncrement) {
    mergeAppendTable(db, name, shape, hasBase, source);
    return;
  }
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
  const natural = naturalIndex(shape);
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

function applyChanges(db, name) {
  const names = tables(db, 'incoming');
  const base = tables(db, 'original');
  if (base.some(table => !names.includes(table))) throw new Error('Incompatible Codex schemas. A baseline table is missing from the task database.');
  const triggers = triggerDefinitions(db);
  const tableSql = table => db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name = ?").get(table)?.sql || '';
  const shapes = Object.fromEntries(names.map(table => [table, describeTable(db, 'main', table, tableSql(table), triggers)]));
  if (names.some(table => !shapes[table])) throw new Error(`Incompatible Codex schemas for ${name}: the host database is missing table ${names.find(table => !shapes[table])}.`);
  for (const table of names) {
    const hostSignature = shapes[table];
    const taskShape = describeTable(db, 'incoming', table, '', []);
    const difference = schemaDifference(hostSignature, taskShape);
    if (difference) throw new Error(`Incompatible Codex schemas for ${table} in ${name}: ${difference}. Run the same stock Codex version and migration in both directories before retrying.`);
    if (base.includes(table)) {
      const baseShape = describeTable(db, 'original', table, '', []);
      const baselineDifference = schemaDifference(hostSignature, baseShape);
      if (baselineDifference) throw new Error(`Incompatible Codex schemas for ${table} in ${name}: the baseline and host schemas differ (${baselineDifference}). Run the same stock Codex version and migration in both directories before retrying.`);
    }
  }

  const handled = new Set();
  if (names.includes('_sqlx_migrations')) handled.add('_sqlx_migrations');
  const context = { shapes, nextTemp: null };
  let tempCounter = 0;
  const nextTemp = prefix => `__hive_merge_${++tempCounter}_${prefix.replaceAll(/[^a-zA-Z0-9_]/gu, '_')}`;
  context.nextTemp = nextTemp;

  const projections = projectionPlans(names, shapes);
  for (const plan of projections) {
    mergeProjection(db, plan, shapes, base, nextTemp(`winners_${plan.checkpoint}`));
    for (const table of plan.group) handled.add(table);
  }
  mergeLocalIdGraphs(db, names, shapes, base, handled, nextTemp);
  for (const table of names) {
    if (handled.has(table)) continue;
    mergeTable(db, context, table, qualified('incoming', table), base.includes(table));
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
      db.prepare('ATTACH DATABASE ? AS original').run((await inspectSet(original)).length ? original : ':memory:');
      db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
      try {
        applyChanges(db, name);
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
