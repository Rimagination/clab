import { homedir } from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';
import { runUsageImport } from './importers.js';
import { dataDirPath } from '../paths.js';

// A Worker can inherit a different OS home from the one its JS environment
// describes. Fail closed before opening any vendor files or creating a DB.
if (!parentPort || workerData?.home !== homedir() || workerData.dataDirPath !== dataDirPath ||
  typeof workerData.initialize !== 'boolean') {
  throw new Error('Invalid local usage worker context');
}
const port = parentPort;
void runUsageImport(workerData.initialize, workerData.review === true, workerData.receipts === true).then(complete => port.postMessage(complete));
