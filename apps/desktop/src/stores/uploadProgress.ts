export const UPLOAD_RATE_STALE_MS = 5000;

export interface UploadSample {
  bytes: number;
  at: number;
  bytesPerSecond?: number;
}

/** Sample engine events so a pause resets the rate even if React batches the job updates. */
export function sampleUpload(bytes: number, previous?: UploadSample): UploadSample {
  const at = performance.now();
  if (!previous || bytes < previous.bytes) return { bytes, at };
  const elapsed = at - previous.at;
  if (bytes === previous.bytes || elapsed < 100) return previous;
  const measured = ((bytes - previous.bytes) * 1000) / elapsed;
  const recentRate = elapsed < UPLOAD_RATE_STALE_MS ? previous.bytesPerSecond : undefined;
  return { bytes, at, bytesPerSecond: recentRate === undefined ? measured : (recentRate + measured) / 2 };
}
