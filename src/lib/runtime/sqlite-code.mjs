// Node keeps SQLite's primary result in the low byte of the extended code.
// BUSY and LOCKED indicate contention. A damaged or full store needs repair.
const sqliteCodes = { 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 8: 'SQLITE_READONLY', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT', 13: 'SQLITE_FULL', 14: 'SQLITE_CANTOPEN', 26: 'SQLITE_NOTADB' };

export function sqliteCode(error) {
  if (error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) && error.errcode > 0 && error.errcode <= 0x7fffffff) return sqliteCodes[error.errcode & 255];
}
