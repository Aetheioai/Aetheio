export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// Streams task results in order while keeping `limit` in flight; rejections are buffered
// until their turn so breaking early never causes unhandled rejections.
export async function* mapOrdered<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): AsyncGenerator<R> {
  const settle = (promise: Promise<R>) =>
    promise.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
  let nextIndex = 0;
  let nextToYield = 0;
  const inFlight = new Map<number, Promise<{ ok: boolean; value?: R; error?: unknown }>>();
  const startReady = () => {
    while (inFlight.size < Math.max(1, limit) && nextIndex < items.length) {
      const index = nextIndex++;
      inFlight.set(index, settle(task(items[index], index)));
    }
  };
  startReady();
  while (inFlight.size > 0) {
    const outcome = await inFlight.get(nextToYield)!;
    inFlight.delete(nextToYield);
    nextToYield++;
    startReady();
    if (!outcome.ok) throw outcome.error;
    yield outcome.value as R;
  }
}
