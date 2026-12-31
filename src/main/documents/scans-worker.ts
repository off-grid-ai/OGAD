// Takes the scans off PDF pages away from the main thread, which big pages would hold up for seconds.
import { parentPort, workerData } from 'node:worker_threads'
import { scansOf } from './scans'

const { pdfPath, pages } = workerData as { pdfPath: string; pages: number[] }
void scansOf(pdfPath, pages).then((scans) => parentPort?.postMessage(scans))
