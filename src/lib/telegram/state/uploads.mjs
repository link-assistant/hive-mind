// Spool files before dispatch. An upload's source can be a short-lived
// sanitized file, a Buffer or a one-shot stream. Never reopen it on replay.
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';

const uploadFields = new Set(['document', 'photo', 'video', 'audio', 'voice', 'video_note', 'animation', 'sticker', 'thumbnail', 'thumb', 'media', 'cover']);
const limit = 50 * 1024 * 1024;
const chunkSize = 1024 * 1024;
export function uploadStore(db, now) {
  db.exec(`CREATE TABLE IF NOT EXISTS upload_chunks(token TEXT,part INTEGER,data BLOB,staged INTEGER,PRIMARY KEY(token,part));
 CREATE INDEX IF NOT EXISTS staged_chunks ON upload_chunks(staged);`);
  const save = db.prepare('INSERT INTO upload_chunks VALUES(?,?,?,?)');
  const read = db.prepare('SELECT data FROM upload_chunks WHERE token=? AND part=?');
  const remove = tokens => {
    for (const token of tokens) db.prepare('DELETE FROM upload_chunks WHERE token=?').run(token);
  };
  async function prepare(payload, parent) {
    // Text-only responses are still durable even when dispatch is cancelled.
    if (!Object.keys(payload).some(key => uploadFields.has(key) && payload[key] && typeof payload[key] === 'object')) return { payload, tokens: [] };
    // Leave time for dispatch inside the receipt worker's three minute RPC.
    const deadline = AbortSignal.timeout(120000);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const tokens = [];
    // Serialize input streams to bound memory and open file descriptors.
    /* eslint-disable no-await-in-loop */
    async function visit(value, fileField = false) {
      signal.throwIfAborted();
      if (!value || typeof value !== 'object') return value;
      if (fileField && (Buffer.isBuffer(value) || value.source != null)) {
        const direct = Buffer.isBuffer(value);
        const source = direct ? value : value.source;
        const file = typeof source === 'string';
        const token = randomUUID();
        tokens.push(token);
        let size = 0;
        let parts = 0;
        const stream = file ? createReadStream(source, { highWaterMark: chunkSize, signal }) : Buffer.isBuffer(source) ? [source] : source;
        if (!Array.isArray(stream) && !stream?.[Symbol.asyncIterator]) throw new Error('Unsupported upload source');
        // A stalled Readable, including one transferred from the parent,
        // must wake even if no more data or end event arrives.
        if (!file && stream instanceof Readable) addAbortSignal(signal, stream);
        for await (const piece of stream) {
          signal.throwIfAborted();
          const bytes = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
          size += bytes.length;
          if (size > limit) throw new Error('Telegram upload exceeds spool limit');
          for (let start = 0; start < bytes.length; start += chunkSize) save.run(token, parts++, bytes.subarray(start, start + chunkSize), now());
        }
        return { token, parts, size, filename: value.filename ?? (file ? basename(source) : undefined) };
      }
      if (Array.isArray(value)) {
        const items = [];
        for (const item of value) items.push(await visit(item));
        return items;
      }
      const copy = { ...value };
      for (const key of Object.keys(copy)) if (uploadFields.has(key) && copy[key] && typeof copy[key] === 'object') copy[key] = await visit(copy[key], true);
      return copy;
    }
    /* eslint-enable no-await-in-loop */
    try {
      // Third-party iterators may ignore cancellation. A late chunk must
      // fail the signal check above before it can recreate removed rows.
      const prepared = await boundedProbe('stage Telegram upload', () => visit(payload), signal);
      signal.throwIfAborted();
      return { payload: prepared, tokens };
    } catch (error) {
      remove(tokens);
      throw error;
    }
  }
  function restore(value, tokens) {
    if (!tokens?.length || !value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => restore(item, tokens));
    if (!tokens.includes(value.token)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item, tokens)]));
    function* chunks() {
      let size = 0;
      for (let i = 0; i < value.parts; i++) {
        const data = read.get(value.token, i)?.data;
        if (!data) throw new Error('Missing upload data');
        size += data.byteLength;
        yield Buffer.from(data);
      }
      if (size !== value.size) throw new Error('Incomplete upload');
    }
    return { filename: value.filename, source: Readable.from(chunks(), { objectMode: false }) };
  }
  function commit(tokens) {
    for (const token of tokens) db.prepare('UPDATE upload_chunks SET staged=NULL WHERE token=?').run(token);
  }
  function prune() {
    db.prepare('DELETE FROM upload_chunks WHERE staged IS NOT NULL AND staged<?').run(now() - 86400000);
  }
  return { prepare, restore, commit, remove, prune };
}
