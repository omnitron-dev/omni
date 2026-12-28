/** Bound the wait without cancelling the underlying work. Release the timer
 * and its async context as soon as either side settles, even on rejection. */
export async function raceWithDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
