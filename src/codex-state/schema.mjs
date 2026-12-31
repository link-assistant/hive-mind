import { constants } from 'node:sqlite';

export const quote = name => '"' + name.replaceAll('"', '""') + '"';
export const qualified = (schema, table) => `${schema}.${quote(table)}`;
export const match = (fields, left, right) => fields.map(field => `${left}.${quote(field)} IS ${right}.${quote(field)}`).join(' AND ');
export const tables = (db, schema) =>
  db
    .prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name`)
    .all()
    .map(row => row.name);
export const isIntegerColumn = column => /\bINT(?:EGER)?\b/iu.test(column?.type || '');

// SQLite's PRAGMAs omit CHECK expressions, generated columns, trigger
// programs and partial index predicates. Compare their SQL tokens too.
// Whitespace and comments outside quoted identifiers/literals are immaterial.
function tokens(sql) {
  return (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[\w$]+|[^\s]/gu) || []).filter(token => !token.startsWith('--') && !token.startsWith('/*')).map(token => (/^[a-z]/iu.test(token) ? token.toLowerCase() : token));
}

export function definitions(db, schema) {
  const objects = db.prepare(`SELECT type,name,sql FROM ${schema}.sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type,name`).all();
  return objects.map(({ type, name, sql }) => [type, name, tokens(sql)]);
}

function incompatible(name, reason) {
  throw Object.assign(new Error(`Incompatible Codex schemas in ${name}: ${reason}. Run the same stock Codex version and migration in both directories before retrying.`), { code: 'SCHEMA_MISMATCH' });
}

// SQLx is optional. If present, an unfinished or unrecognizable migration
// ledger is not evidence of a usable schema, even on first publication.
export function checkMigrations(db, name, schema) {
  const columns = db.prepare("SELECT name FROM pragma_table_xinfo('_sqlx_migrations', ?)").all(schema);
  if (!columns.length) return;
  for (const field of ['version', 'success', 'checksum']) {
    if (!columns.some(column => column.name === field)) incompatible(name, schema + ' missing migration field ' + field);
  }
  if (db.prepare(`SELECT 1 FROM ${schema}._sqlx_migrations WHERE success IS NOT 1 OR version IS NULL OR checksum IS NULL LIMIT 1`).get()) incompatible(name, schema + ' incomplete migration');
}

export function checkSchemas(db, name, hasBase) {
  const host = definitions(db, 'main');
  for (const schema of hasBase ? ['incoming', 'original'] : ['incoming']) {
    const other = definitions(db, schema);
    // A host-only secondary lookup index adds no row constraint. Never
    // discard an incoming object or relax unique or migration checks.
    const entries = new Map(other.map(([type, key, sql]) => [type + ' ' + key, sql]));
    for (const [type, key, sql] of host) {
      const object = type + ' ' + key;
      const prior = entries.get(object);
      if (!prior && type === 'index' && sql[0] === 'create' && sql[1] === 'index') continue;
      if (!prior) incompatible(name, schema + ' missing ' + object);
      if (JSON.stringify(sql) !== JSON.stringify(prior)) incompatible(name, schema + ' and host differ at ' + object);
      entries.delete(object);
    }
    if (entries.size) incompatible(name, schema + ' contains additional ' + entries.keys().next().value);
    for (const pragma of ['user_version', 'application_id']) {
      if (db.prepare(`PRAGMA main.${pragma}`).get()[pragma] !== db.prepare(`PRAGMA ${schema}.${pragma}`).get()[pragma]) incompatible(name, `${schema} ${pragma} differs`);
    }
    if (host.some(([type, table]) => type === 'table' && table === '_sqlx_migrations')) {
      // Ignore installation times, which vary across independent first runs.
      const migrations = side => `SELECT version,success,checksum FROM ${side}._sqlx_migrations`;
      for (const [left, right] of [
        ['main', schema],
        [schema, 'main'],
      ]) {
        if (db.prepare(`${migrations(left)} EXCEPT ${migrations(right)} LIMIT 1`).get()) incompatible(name, `${schema} migration checksums differ`);
      }
    }
  }
}

function describeTable(db, name) {
  const columns = db.prepare('SELECT name,type,"notnull",pk FROM pragma_table_info(?, \'main\') ORDER BY cid').all(name);
  const pk = columns
    .filter(column => column.pk)
    .sort((a, b) => a.pk - b.pk)
    .map(column => column.name);
  const byName = Object.fromEntries(columns.map(column => [column.name, column]));
  const unique = [];
  for (const index of db.prepare(`SELECT name FROM pragma_index_list(?, 'main') WHERE "unique" AND NOT partial AND origin != 'pk' ORDER BY name`).all(name)) {
    const fields = db
      .prepare("SELECT name FROM pragma_index_info(?, 'main') ORDER BY seqno")
      .all(index.name)
      .map(row => row.name);
    if (fields.every(field => Object.hasOwn(byName, field))) unique.push({ columns: fields });
  }
  if (!pk.length) {
    const key = unique.find(index => index.columns.every(field => byName[field].notnull));
    if (!key) incompatible(name, 'missing a non-null primary or unique key');
    pk.push(...key.columns);
  }
  const sql = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?").get(name).sql;
  const autoIncrement = tokens(sql).includes('autoincrement');
  const foreignKeys = db.prepare(`SELECT id,"table" AS parent,"from" AS field,"to" AS target FROM pragma_foreign_key_list(?, 'main')`).all(name);
  return { name, columns, pk, byName, unique, autoIncrement, foreignKeys };
}

export function describeSchema(db, names) {
  const shapes = Object.fromEntries(names.map(name => [name, describeTable(db, name)]));
  const triggers = db.prepare("SELECT name,tbl_name FROM main.sqlite_schema WHERE type='trigger'").all();
  if (!triggers.length) return shapes;
  // Let SQLite resolve quoted targets and UPDATE OF clauses when compiling
  // the host triggers. No statement is run and no task SQL is executed.
  const owners = new Map(triggers.map(row => [row.name, row.tbl_name]));
  db.setAuthorizer((action, target, column, schema, trigger) => {
    if (trigger && schema === 'main' && owners.get(trigger) !== target && Object.hasOwn(shapes, target)) {
      // INSERT triggers generate rows (e.g. queue revisions). An UPDATE
      // trigger only owns the columns it changes, not the rest of the row.
      if (action === constants.SQLITE_INSERT) shapes[target].triggerMaintained = true;
      if (action === constants.SQLITE_UPDATE) (shapes[target].derived ??= new Set()).add(column);
    }
    return constants.SQLITE_OK;
  });
  try {
    for (const table of new Set(owners.values())) {
      if (!Object.hasOwn(shapes, table)) continue;
      const target = qualified('main', table);
      const fields = shapes[table].columns.map(({ name }) => quote(name) + '=' + quote(name));
      db.prepare(`EXPLAIN INSERT INTO ${target} DEFAULT VALUES`);
      db.prepare(`EXPLAIN UPDATE ${target} SET ${fields.join(',')}`);
      db.prepare(`EXPLAIN DELETE FROM ${target}`);
    }
  } finally {
    db.setAuthorizer(null);
  }
  return shapes;
}

// A host or task can acquire additional nullable columns
// since launch. Model their previous values as NULL on a disposable copy.
// checkSchemas still compares every definition, pragma and migration before
// using it. No vendor SQL, default expressions or constraints are replayed.
export function nullableAdditions(db, older, newer) {
  const changes = [];
  for (const table of tables(db, newer)) {
    const fields = side => db.prepare('SELECT * FROM pragma_table_xinfo(?,?) ORDER BY cid').all(table, side);
    const old = fields(older);
    if (!old.length) continue;
    const added = fields(newer).slice(old.length);
    // A shorter writer schema than the launch copy indicates a removal.
    if (added.length && older === 'incoming' && fields('original').length > old.length) return [];
    for (const column of added) {
      if (column.hidden || column.pk || column.notnull || column.dflt_value !== null || !/^(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)$/iu.test(column.type) || !/^[a-z_][a-z_0-9]*$/iu.test(column.name)) return [];
      changes.push({ table, name: column.name, type: column.type });
    }
  }
  return changes;
}
