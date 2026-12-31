const MiB = 1024 ** 2;

/** Leave 1/64 of each volume free, rounded up to MiB and bounded to 1–8 GiB. */
export function runtimeReserveBytes(totalBytes: number): number {
  const share = Math.ceil(totalBytes / (64 * MiB));
  return Math.min(8192, Math.max(1024, share)) * MiB;
}
