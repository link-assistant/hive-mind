import { parentPort, workerData } from 'node:worker_threads';
import { uploadSessionLog } from '../lib/sessions/monitor/kill-sections.mjs';

parentPort.postMessage(Boolean(await uploadSessionLog(workerData)));
