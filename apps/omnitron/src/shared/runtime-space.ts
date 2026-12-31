const MiB = 1024 ** 2;
const GiB = 1024 * MiB;

/** Leave 1/64 of each volume free, rounded up to MiB and bounded to 1–8 GiB. */
export function runtimeReserveBytes(totalBytes: number): number {
  const share = Math.ceil(totalBytes / (64 * MiB));
  return Math.min(8192, Math.max(1024, share)) * MiB;
}

/** Single-drive MinIO reserves twice the known PUT or part size, or 1 GiB
 * when the size is unknown. More than the 1% floor must remain afterwards.
 * These bounds alone never establish that the bucket accepts a write. */
export function minioHeadroom(available: number, total: number) {
  const reserve = Math.floor(total / 100);
  const remaining = available - reserve;
  const largest = Math.floor((remaining - 1) / 2);
  const unknownSizeFits = remaining > GiB;
  const minimumForGiBPart = reserve + 2 * GiB + 1;
  return {
    reserve, remaining, largest, unknownSizeFits, minimumForGiBPart,
    limit: remaining <= 0 ? 'floor' : !unknownSizeFits ? 'unknown-size' : available < minimumForGiBPart ? 'part' : null,
  } as const;
}
