// Issue #4258 CI investigation: makes every https request to models.dev stall forever (as seen on a CI runner),
// so `solve --only-prepare-command` can be checked for exiting on its own. Use with `node --import`.
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
const realGet = https.get;
https.get = function (url, ...rest) {
  if (String(url?.href ?? url?.host ?? url).includes('models.dev')) {
    const request = new EventEmitter();
    request.destroy = error => queueMicrotask(() => error && request.emit('error', error));
    request.setTimeout = () => request;
    setInterval(() => {}, 60_000); // keeps the event loop busy like an open socket would
    return request;
  }
  return realGet.call(this, url, ...rest);
};
syncBuiltinESMExports();
