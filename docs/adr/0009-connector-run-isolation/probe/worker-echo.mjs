/** Companion of probe-child.mjs: a worker the probe starts when worker_threads are reachable. */
import { parentPort } from 'node:worker_threads';

parentPort.postMessage('ok');
