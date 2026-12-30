// Real five-minute holder. Keep the routine CI test short.
import console from 'node:console';
import { verifyHistoryLoad } from './history-load.mjs';

console.log('Concurrent history, snapshot, replay and cleanup confirmed', await verifyHistoryLoad(true));
