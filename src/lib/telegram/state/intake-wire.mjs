import { ReadableStream } from 'node:stream/web';
// One channel per operation. Only the submitting process supplies callbacks,
// scoped to this request. Object identity distinguishes a capability from
// anything supplied by a Telegram message, even a matching property name.
import { Readable } from 'node:stream';
import { transferableAbortSignal } from 'node:util';
import { deliveryContext } from '../delivery.mjs';

export function post(port, packet, callbacks) {
  const transfers = new Set();
  const functions = new Map();
  const encode = value => {
    if (typeof value === 'function') {
      const marker = {};
      functions.set(marker, callbacks.push(value) - 1);
      return marker;
    }
    if (!value || typeof value !== 'object') return value;
    if (value instanceof AbortSignal) {
      const signal = transferableAbortSignal(value);
      transfers.add(signal);
      return signal;
    }
    if (value instanceof Readable) {
      const stream = Readable.toWeb(value);
      transfers.add(stream);
      return stream;
    }
    if (value instanceof Uint8Array || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map(encode);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  };
  const { stage, durable, terminal, id, updateId, signal } = deliveryContext.getStore() || {};
  port.postMessage({ packet: encode(packet), functions, context: encode({ stage, durable, terminal, id, updateId, signal }) }, [...transfers]);
}
export function decode({ packet, functions }, invoke) {
  function visit(value) {
    if (!value || typeof value !== 'object') return value;
    if (functions.has(value)) {
      if (!invoke) throw new Error('Unexpected intake capability');
      return (...args) => invoke(functions.get(value), args);
    }
    if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ReadableStream) return Readable.fromWeb(value);
    if (value instanceof AbortSignal || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map(visit);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
  }
  return visit(packet);
}
export async function answer(port, operation, callback) {
  try {
    const value = await operation();
    post(port, { callback, value });
  } catch (error) {
    const { name, message, code, response, parameters, localThrottle, reason, errno, errcode, errstr } = error || {};
    post(port, { callback, failure: { name, message, code, response, parameters, localThrottle, reason, errno, errcode, errstr } });
  }
}
export function settle({ failure, value }, resolve, reject) {
  if (!failure) return resolve(value);
  reject(Object.assign(new Error(failure.message), failure));
}
