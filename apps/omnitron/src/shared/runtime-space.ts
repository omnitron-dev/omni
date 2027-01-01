const MiB = 1024 ** 2;
const GiB = 1024 * MiB;

/** Leave 1/64 of each volume free, rounded up to MiB and bounded to 1–8 GiB. */
export function runtimeReserveBytes(totalBytes: number): number {
  const share = Math.ceil(totalBytes / (64 * MiB));
  return Math.min(8192, Math.max(1024, share)) * MiB;
}

/** The only negative backend installation result that precedes creation of a copy.
 * This does not assert that a prior transfer or an unrelated installer had no effect. */
export class RuntimeCopyRefused extends Error {
  readonly artifact: string;
  constructor(artifact: string, message: string) { super(message); this.artifact = artifact; }

  static reply(artifact: string) {
    return { ok: false, error: 'Runtime reserve would be exceeded before copy',
      data: { schema: 1, kind: 'runtime-copy-refused', artifact } };
  }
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

/** Most restrictive reading before pending reservations. Keep its signed
 * margin: the least free bytes may belong to a much smaller quota. */
export function storageMargin<T extends { role: string; availableBytes: number; totalBytes: number }>(
  readings: readonly T[], protectsMinio = readings.some(r => r.role === 'minio-data'),
) {
  let result: { reading: T; reserveBytes: number; marginBytes: number } | undefined;
  for (const reading of readings) {
    const { availableBytes, totalBytes } = reading;
    const minimum = protectsMinio ? minioHeadroom(availableBytes, totalBytes).minimumForGiBPart : 0;
    const reserveBytes = Math.max(runtimeReserveBytes(totalBytes), minimum);
    const marginBytes = availableBytes - reserveBytes;
    if (!result || marginBytes < result.marginBytes) result = { reading, reserveBytes, marginBytes };
  }
  return result;
}
