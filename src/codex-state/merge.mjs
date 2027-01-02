/** Three-way merge for stock Codex SQLite stores. Run in the maintenance worker,
 * after the container stops. Values (including blobs and i64s) stay in SQL. */
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { recordCheckpoint, recoverCheckpoint, recoverCreation } from './checkpoint.mjs';
import path from 'node:path';
import { checkDatabase, inspectSet, openDatabase, sameSnapshot, snapshot } from './sqlite.mjs';

import { nullableAdditions, checkMigrations, checkSchemas, describeSchema, isIntegerColumn, match, qualified, quote, tables } from './schema.mjs';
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

// A stale fork must not recreate a deleted row or break a tie by
// arrival order. Leave both copies available for offline resolution.
function rejectConflicts(db, host, source, base, keys, fields, mutable) {
  const time = timestampField(mutable);
  const tied = time ? `(h.${quote(time)} IS NULL OR f.${quote(time)} IS NULL OR h.${quote(time)} IS f.${quote(time)})` : '1';
  if (!mutable.length) return;
  const conflicts = existing => {
    const different = mutable.map(quote).map(field => {
      const changed = existing ? ` AND h.${field} IS NOT b.${field} AND f.${field} IS NOT b.${field}` : '';
      return `(h.${field} IS NOT f.${field}${changed})`;
    });
    return `EXISTS (SELECT 1 FROM ${host} h WHERE ${match(keys, 'h', 'f')} AND ${tied} AND (${different.join(' OR ')}))`;
  };
  const test = base
    ? `CASE WHEN EXISTS (SELECT 1 FROM ${base} b WHERE ${match(keys, 'b', 'f')})
    THEN EXISTS (SELECT 1 FROM ${base} b WHERE ${match(keys, 'b', 'f')} AND NOT (${match(fields, 'b', 'f')})
      AND (NOT EXISTS (SELECT 1 FROM ${host} h WHERE ${match(keys, 'h', 'f')}) OR ${conflicts(true)}))
    ELSE ${conflicts(false)} END`
    : conflicts(false);
  if (db.prepare(`SELECT 1 FROM ${source} f WHERE ${test} LIMIT 1`).get()) {
    throw Object.assign(new Error('Conflicting Codex history changes. Retaining the fork.'), { code: 'SQLITE_HISTORY_CONFLICT' });
  }
}

function mergeRegularTable(db, table, shape, hasBase, source, keys = shape.pk, updateFields = null) {
  const fields = shape.columns.map(column => column.name);
  const mutable = (updateFields ?? fields.filter(field => !keys.includes(field))).filter(field => !shape.derived?.has(field));
  rejectConflicts(db, qualified('main', table), source, hasBase, keys, fields, mutable);
  deleteStaleRows(db, table, fields, keys, hasBase, source);
  if (mutable.length) {
    const time = timestampField(mutable);
    const assign = mutable.map(field => {
      const keep = [];
      if (hasBase) keep.push(`f.${quote(field)} IS b.${quote(field)}`);
      if (time) keep.push(`(h.${quote(time)} > f.${quote(time)}${hasBase ? ` AND h.${quote(field)} IS NOT b.${quote(field)}` : ''})`);
      return keep.length ? `${quote(field)}=CASE WHEN ${keep.join(' OR ')} THEN h.${quote(field)} ELSE f.${quote(field)} END` : `${quote(field)}=f.${quote(field)}`;
    });
    db.exec(`UPDATE OR ABORT ${qualified('main', table)} AS h SET ${assign.join(', ')}
      FROM ${source} f ${hasBase ? `LEFT JOIN ${hasBase} b ON ${match(keys, 'b', 'f')}` : ''}
      WHERE ${match(keys, 'h', 'f')} AND ${changedRows(fields, hasBase)}`);
  }
  db.exec(`INSERT OR ABORT INTO ${qualified('main', table)} (${fields.map(quote).join(', ')})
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
    INSERT OR ABORT INTO ${qualified('main', table)} (${fields.map(quote).join(', ')})
    SELECT ${values.join(', ')} FROM numbered f`);
}

function naturalIndex(shape) {
  if (shape.pk.length !== 1) return null;
  const candidates = shape.unique.filter(index => index.columns.length > 0 && !index.columns.some(column => shape.pk.includes(column)) && index.columns.every(column => !isIntegerColumn(shape.byName[column])));
  candidates.sort((left, right) => {
    const leftNotNull = left.columns.every(column => shape.byName[column].notnull) ? 0 : 1;
    const rightNotNull = right.columns.every(column => shape.byName[column].notnull) ? 0 : 1;
    return leftNotNull - rightNotNull || left.columns.join(',').localeCompare(right.columns.join(','));
  });
  return candidates[0] ?? null;
}

function orderedConfig(shape) {
  for (const index of shape.unique) {
    if (index.columns.length < 2) continue;
    const slot = index.columns.at(-1);
    const partition = index.columns.slice(0, -1);
    if (shape.pk.includes(slot) || !/(?:order|ordinal|position|slot|page)$/iu.test(slot)) continue;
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
    const [key] = shape.pk;
    if (shape.pk.length !== 1 || !/TEXT/iu.test(shape.byName[key].type)) continue;
    const offsets = shape.columns.filter(column => isIntegerColumn(column) && /^next_.*offset$/iu.test(column.name));
    const offset = offsets.find(column => /byte/iu.test(column.name)) || offsets[0];
    if (!offset) continue;
    // Membership requires an actual per-stream page key. A similarly named
    // integer on another table is insufficient evidence to replace its rows.
    const members = names.filter(other => {
      const member = shapes[other];
      return [member.pk, ...member.unique.map(index => index.columns)].some(fields => fields.length === 2 && fields[0] === key && isIntegerColumn(member.byName[fields[1]]) && /(?:ordinal|offset|page|position|slot)$/iu.test(fields[1]));
    });
    if (members.length) plans.push({ checkpoint: name, key, checkpointOffset: offset.name, group: [name, ...members] });
  }
  return plans;
}

function mergeProjection(db, plan, shapes, hasBase, tempName) {
  const { checkpoint, checkpointOffset, key, group } = plan;
  const fields = shapes[checkpoint].columns.map(column => column.name);
  const winners = tempRef(tempName);
  const source = qualified('incoming', checkpoint);
  const baseline = qualified('original', checkpoint);
  const host = qualified('main', checkpoint);
  const id = quote(key);
  const offset = quote(checkpointOffset);
  db.exec(`CREATE TEMP TABLE ${quote(tempName)} (stream TEXT PRIMARY KEY);
    INSERT INTO ${winners} SELECT f.${id} FROM ${source} f LEFT JOIN ${host} h USING (${id})
    WHERE ${changedRows(fields, hasBase && baseline)}
      AND (h.${id} IS NULL OR f.${offset} >= h.${offset})
      ${hasBase ? `AND NOT EXISTS (SELECT 1 FROM ${baseline} b WHERE b.${id}=f.${id} AND b.${offset}=f.${offset} AND b.${offset}=h.${offset})` : ''}`);
  if (hasBase) {
    db.exec(`INSERT INTO ${winners}
      SELECT b.${id} FROM ${baseline} b JOIN ${host} h ON ${match(fields, 'h', 'b')}
      WHERE NOT EXISTS (SELECT 1 FROM ${source} f WHERE f.${id}=b.${id})`);
    // Realtime rows and extra metadata can change without advancing the
    // cursor. Merge those field deltas only within the same durable prefix.
    const stable = `SELECT b.${id} FROM ${baseline} b JOIN ${host} h USING (${id}) JOIN ${source} f USING (${id})
      WHERE b.${offset}=h.${offset} AND b.${offset}=f.${offset} AND b.${id} NOT IN (SELECT stream FROM ${winners})`;
    for (const table of group) {
      const slice = schema => `(SELECT * FROM ${qualified(schema, table)} WHERE ${id} IN (${stable}))`;
      mergeRegularTable(db, table, shapes[table], slice('original'), slice('incoming'));
    }
  }
  for (const table of group) db.exec(`DELETE FROM ${qualified('main', table)} WHERE ${id} IN (SELECT stream FROM ${winners})`);
  for (const table of group) {
    const list = shapes[table].columns.map(column => quote(column.name)).join(',');
    db.exec(`INSERT OR ABORT INTO ${qualified('main', table)} (${list}) SELECT ${list} FROM ${qualified('incoming', table)}
      WHERE ${id} IN (SELECT stream FROM ${winners})`);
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
  if (natural && natural.columns.every(field => shape.byName[field].notnull)) {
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

// Trace the cost of delta statements without sending SQL, identifiers or
// values over IPC. Use the original connection directly outside debug mode.
function measuredWrites(connection, trace) {
  if (!trace) return connection;
  return {
    prepare: connection.prepare.bind(connection),
    exec(sql) {
      const kind = /^(DELETE|INSERT|UPDATE|CREATE|WITH)\b/.exec(sql)?.[1] ?? 'other';
      if (kind === 'DELETE' && sql.includes('_mapped')) {
        const details = connection.prepare('EXPLAIN QUERY PLAN ' + sql).all();
        const scan = details.some(row => /^SCAN b\b/.test(row.detail));
        trace(scan ? 'mapped-baseline-scan' : 'mapped-baseline-index', 0);
      }
      const start = performance.now();
      try {
        return connection.exec(sql);
      } finally {
        trace(kind, performance.now() - start);
      }
    },
  };
}
function applyChanges(connection, name, hasBase, trace, hostOnly) {
  checkSchemas(connection, name, hasBase);
  const names = tables(connection, 'main').filter(table => table !== '_sqlx_migrations');
  const shapes = describeSchema(connection, names);
  const db = measuredWrites(connection, trace);
  let counter = 0;
  const nextTemp = prefix => '__hive_merge_' + ++counter + '_' + prefix;
  const handled = new Set();
  const plans = projectionPlans(names, shapes);
  for (const { table, name: field } of hostOnly) {
    const shape = shapes[table];
    // Replacing an entire page or stream could discard host-only data.
    // Restrict adaptation to ordinary per-field updates. NULL placeholders
    // still participate in the stale-row comparison to protect newer rows.
    if (!shape || timestampField([field]) || orderedConfig(shape) || plans.some(plan => plan.group.includes(table)) || connection.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='trigger'").get()) {
      throw Object.assign(new Error('Incompatible Codex schemas in ' + name + ' at host-only column ' + table + '.' + field), { code: 'SCHEMA_MISMATCH' });
    }
    (shape.derived ??= new Set()).add(field);
  }
  for (const plan of plans) {
    if (plan.group.some(table => handled.has(table))) throw new Error('Ambiguous Codex SQLite projection checkpoints.');
    mergeProjection(db, plan, shapes, hasBase, nextTemp('winners'));
    for (const table of plan.group) handled.add(table);
  }
  const remaining = names.filter(table => !handled.has(table) && !shapes[table].triggerMaintained);
  for (const table of remaining) shapes[table].natural = naturalIndex(shapes[table]);
  mapLocalIds(db, remaining, shapes, hasBase, nextTemp);
  for (const table of remaining) mergeTable(db, shapes[table]);
}

// quick_check does not compare index keys to table rows. Check each
// changed input before its indexes can influence the delta or be published.
// The worker must close all connections before attempting an offline repair.
function validateInput(db, name, copy, schema = 'main') {
  if (db.prepare('PRAGMA ' + schema + '.integrity_check(1)').get().integrity_check !== 'ok') {
    throw Object.assign(new Error('Integrity check failed in ' + copy + ' copy of ' + name), { code: 'SQLITE_INVALID_INPUT', copy });
  }
  checkMigrations(db, name, schema);
}

// Only adapt a scratch copy. The task, retained baseline and checkpoint
// used for the next resume must all stay at the writer's schema version.
async function alignStagedColumns(db, name, staging, side, source, additions) {
  if (!additions.length) return;
  db.exec('DETACH DATABASE ' + side);
  const temporary = path.join(staging, name + '.' + side);
  await snapshot(source, temporary);
  db.prepare('ATTACH DATABASE ? AS ' + side).run(temporary);
  for (const change of additions) {
    try {
      db.exec('ALTER TABLE ' + qualified(side, change.table) + ' ADD COLUMN ' + change.name + ' ' + change.type);
    } catch (error) {
      throw Object.assign(new Error('Incompatible Codex schemas in ' + name + ' at table ' + change.table + ' column ' + change.name, { cause: error }), { code: 'SCHEMA_MISMATCH' });
    }
  }
}

export async function mergeDatabase({ name, sqlite, work, baseline, staging, afterCommit, trace }) {
  const target = path.join(sqlite, name);
  const file = path.join(staging, name);
  const original = path.join(baseline, name);
  const identities = path.join(baseline, '.' + name + '.ids');
  await recoverCreation(original, target);
  await recoverCheckpoint(identities, original, target);
  const previous = await inspectSet(original);
  if (previous.length && previous[0].suffix !== '') throw new Error('Incomplete Codex SQLite baseline.');
  const current = await inspectSet(target);
  const incomingFile = path.join(work, name);
  if (current[0]?.suffix === '' && previous.length && (await sameSnapshot(original, incomingFile))) return false;
  const measure = async (phase, run) => {
    const start = performance.now();
    try {
      return await run();
    } finally {
      trace?.(phase, performance.now() - start);
    }
  };
  await measure('snapshot', () => snapshot(incomingFile, file));
  // WAL pages and the backup header can make the raw task file differ
  // from its committed baseline. Compare the consistent online backup.
  // The caller still fences retirement against later writer generations.
  if (current[0]?.suffix === '' && previous.length && (await measure('compare', () => sameSnapshot(original, file)))) return false;
  const incoming = openDatabase(file);
  try {
    await measure('integrity-work', () => validateInput(incoming, name, 'work'));
    if (!tables(incoming, 'main').length) throw new Error('Incomplete Codex database. No application tables found.');
    if (incoming.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid Codex database. A foreign key references a missing row.');
  } finally {
    incoming.close();
  }
  if (!current.length) {
    // A first run (including recovery) has no schema to merge into. Publish
    // only a complete SQLite backup, without replacing a racing creator.
    const publish = original + '.publish';
    await fs.rename(file, original + '.first');
    await fs.copyFile(original + '.first', publish, fs.constants.COPYFILE_EXCL);
    await fs.link(publish, target);
    await afterCommit?.();
    await recoverCreation(original, target);
  } else {
    if (current[0].suffix !== '') throw new Error('Refusing to overwrite orphaned SQLite sidecars.');
    const db = openDatabase(target, false);
    try {
      db.prepare('ATTACH DATABASE ? AS incoming').run(file);
      db.prepare('ATTACH DATABASE ? AS original').run(previous.length ? original : ':memory:');

      let hostOnly = [];
      if (previous.length) {
        await measure('integrity-baseline', () => validateInput(db, name, 'baseline', 'original'));
        hostOnly = nullableAdditions(db, 'incoming', 'main');
        await alignStagedColumns(db, name, staging, 'incoming', file, hostOnly);
        checkSchemas(db, name, false);
        await alignStagedColumns(db, name, staging, 'original', original, nullableAdditions(db, 'original', 'incoming'));
      }
      db.prepare('ATTACH DATABASE ? AS identity').run(identities);
      // A cascade could erase unrelated host rows added after launch. Apply
      // explicit task deltas only, then validate the entire graph at commit.
      db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
      try {
        await measure('integrity-host', () => validateInput(db, name, 'sqlite'));
        applyChanges(db, name, previous.length > 0, trace, hostOnly);
        if (db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Codex SQLite merge would break a foreign key.');
        await measure('quick-check', () => checkDatabase(db));
        await measure('checkpoint', () => recordCheckpoint(db, original, file));
        await measure('COMMIT', () => db.exec('COMMIT'));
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
  if (current.length) {
    await afterCommit?.();
    await recoverCheckpoint(identities, original, target);
  }
  return true;
}
