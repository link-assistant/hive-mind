import { parentPort, workerData } from 'node:worker_threads';
import { uploadSessionLog } from '../session-monitor.kill-sections.lib.mjs';

parentPort.postMessage(Boolean(await uploadSessionLog(workerData)));
