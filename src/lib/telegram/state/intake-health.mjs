import { parentPort, workerData } from 'node:worker_threads';
import { intakeHealth } from './intake.mjs';
parentPort.postMessage(intakeHealth(workerData.dir, workerData.options));
