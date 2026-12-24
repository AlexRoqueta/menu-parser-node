/** Bounded-concurrency helpers that keep successful results when some calls fail. */
export type Settled<R> = { ok: true; value: R } | { ok: false; error: unknown };

export async function mapSettled<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<Settled<R>[]> {
  const results: Settled<R>[] = new Array(items.length);
  let next = 0;
  // A non-retryable account/model error will fail every call: stop spending.
  let fatal: unknown;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      if (fatal) {
        results[i] = { ok: false, error: fatal };
        continue;
      }
      try {
        results[i] = { ok: true, value: await worker(items[i], i) };
      } catch (error) {
        if ((error as { fatal?: boolean })?.fatal) fatal = error;
        results[i] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run));
  return results;
}

/**
 * Return the successful values. Failures are passed to `onFailure`; without a
 * handler, or when every item failed, the first error is thrown so nothing is
 * ever dropped silently.
 */
export function keepSucceeded<R>(
  results: Settled<R>[],
  onFailure?: (index: number, error: unknown) => void
): R[] {
  const values: R[] = [];
  const failures: { index: number; error: unknown }[] = [];
  results.forEach((r, index) => {
    if (r.ok) values.push(r.value);
    else failures.push({ index, error: r.error });
  });
  if (failures.length > 0) {
    if (!onFailure || values.length === 0) throw failures[0].error;
    for (const f of failures) onFailure(f.index, f.error);
  }
  return values;
}
