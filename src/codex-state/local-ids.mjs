import { qualified, quote, match } from './schema.mjs';

// The private map survives a retained container's next resume. The task
// continues to use its original IDs, even when the host allocated new ones.
function mappedSource(db, shape, schema, remaps, nextTemp) {
  const source = qualified(schema, shape.name);
  // The common case has no collisions. Avoid copying both complete log
  // tables into temp storage when every ID can stay in place.
  if (![...remaps.values()].some(table => db.prepare(`SELECT 1 FROM ${qualified('identity', table)} LIMIT 1`).get())) return source;
  const fields = shape.columns.map(({ name }) => {
    const field = 'f.' + quote(name);
    if (!remaps.has(name)) return field;
    const map = qualified('identity', remaps.get(name));
    return `coalesce((SELECT target_id FROM ${map} WHERE source_id=${field}), ${field}) AS ${quote(name)}`;
  });
  const result = qualified('temp', nextTemp('mapped'));
  // COALESCE has no affinity. Derive the temporary schema from the original
  // columns first so lookups can use all parts of a composite key. No casts
  // of user values, including nullable references and 64-bit identifiers.
  const columns = shape.columns.map(({ name }) => quote(name)).join(',');
  db.exec(`CREATE TABLE ${result} AS SELECT ${columns} FROM ${source} LIMIT 0`);
  db.exec(`INSERT INTO ${result} SELECT ${fields.join(',')} FROM ${source} f`);
  db.exec(`CREATE UNIQUE INDEX temp.${quote(nextTemp('key'))} ON ${result.slice(5)} (${shape.pk.map(quote).join(',')})`);
  return result;
}

function allocate(db, shape, source, hasBase) {
  const table = qualified('main', shape.name);
  const original = qualified('original', shape.name);
  const map = qualified('identity', shape.name);
  const id = quote(shape.pk[0]);
  db.exec(`CREATE TABLE IF NOT EXISTS ${map} (source_id INTEGER PRIMARY KEY,target_id INTEGER NOT NULL UNIQUE)`);
  // Only new rows can collide. An unchanged predecessor must never be
  // reinserted just because the host deleted it after the fork.
  const added = `NOT EXISTS (SELECT 1 FROM ${map} m WHERE m.source_id=f.${id})
    ${hasBase ? `AND NOT EXISTS (SELECT 1 FROM ${original} b WHERE b.${id}=f.${id})` : ''}`;
  if (shape.natural) {
    const fields = shape.natural.columns;
    db.exec(`INSERT INTO ${map}
      SELECT f.${id},h.${id} FROM ${source} f JOIN ${table} h ON ${match(fields, 'h', 'f')}
      WHERE ${added} AND ${fields.map(field => 'f.' + quote(field) + ' IS NOT NULL').join(' AND ')}`);
  }
  const floor = shape.autoIncrement ? db.prepare('SELECT seq FROM main.sqlite_sequence WHERE name=?') : null;
  floor?.setReadBigInts(true);
  const sequence = floor?.get(shape.name)?.seq ?? 0;
  const insert = db.prepare(
    `WITH bounds AS (
    SELECT max(?, coalesce((SELECT max(${id}) FROM ${table}),0), coalesce((SELECT max(${id}) FROM ${source}),0), coalesce((SELECT max(target_id) FROM ${map}),0)) AS highest
  )
  INSERT INTO ${map}
    SELECT f.${id}, bounds.highest + row_number() OVER (ORDER BY f.${id})
    FROM ${source} f CROSS JOIN bounds
    WHERE ${added} AND (EXISTS (SELECT 1 FROM ${table} h WHERE h.${id}=f.${id})
      OR EXISTS (SELECT 1 FROM ${map} m WHERE m.target_id=f.${id})
      OR f.${id} <= ?)`
  );
  insert.setReadBigInts(true);
  insert.run(sequence, sequence);
}

// Resolve parents before their children, including children which are
// parents in turn. SQL NULL references remain NULL. Never infer a foreign
// key from a column name or silently drop a row in an inner join.
export function mapLocalIds(db, names, shapes, hasBase, nextTemp) {
  const lookup = new Map(names.map(name => [name.toLowerCase(), shapes[name]]));
  for (const name of names) {
    const shape = shapes[name];
    for (const fk of shape.foreignKeys) {
      const parent = lookup.get(fk.parent.toLowerCase());
      if (!parent || parent.pk.length !== 1 || (fk.target && fk.target.toLowerCase() !== parent.pk[0].toLowerCase())) continue;
      if (parent.byName[parent.pk[0]].type.toUpperCase() !== 'INTEGER') continue;
      if (shape.foreignKeys.some(other => other !== fk && other.id === fk.id)) throw new Error('Unsupported composite local IDs in Codex SQLite schema.');
      parent.local = true;
      const field = shape.columns.find(column => column.name.toLowerCase() === fk.field.toLowerCase())?.name;
      if (!field || shape.references?.some(ref => ref.field === field)) throw new Error('Ambiguous local reference in Codex SQLite schema.');
      (shape.references ??= []).push({ field, parent });
    }
  }
  const remaining = new Set(names);
  while (remaining.size) {
    const before = remaining.size;
    for (const name of remaining) {
      const shape = shapes[name];
      const references = shape.references || [];
      if (references.some(({ parent }) => remaining.has(parent.name))) continue;
      const remaps = new Map(references.map(({ field, parent }) => [field, parent.name]));
      if (shape.local || shape.autoIncrement || (shape.natural && shape.byName[shape.pk[0]].type.toUpperCase() === 'INTEGER')) {
        const pk = shape.pk[0];
        if (remaps.has(pk)) throw new Error('Unsupported overlapping local IDs in Codex SQLite schema.');
        const incoming = mappedSource(db, shape, 'incoming', remaps, nextTemp);
        allocate(db, shape, incoming, hasBase);
        remaps.set(pk, name);
        shape.natural = null;
      }
      shape.source = mappedSource(db, shape, 'incoming', remaps, nextTemp);
      shape.original = hasBase && mappedSource(db, shape, 'original', remaps, nextTemp);
      remaining.delete(name);
    }
    if (remaining.size === before) throw new Error('Unsupported cyclic local IDs in Codex SQLite schema.');
  }
}
