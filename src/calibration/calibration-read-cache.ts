import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Las consultas del Centro leen el mismo archivo muchas veces: el resumen y
 * el listado corren juntos, y cada foto vuelve a abrir el expediente.
 * Esta memoria dura unos segundos, no guarda errores y se vacía al escribir.
 */

export const CALIBRATION_READ_CACHE_TTL_MS = 20_000;

const invalidationClock = new AsyncLocalStorage<{ ms: number }>();

type Entry = { expiresAt: number; value: string | null };

const stored = new Map<string, Entry>();
const flying = new Map<string, Promise<string | null>>();
let generation = 0;

let freshnessInvalidator: ((writer: string) => Promise<void>) | null = null;

/** El proceso que escribe en GitHub avisa a las demás réplicas. Sin registro, solo se vacía esta memoria. */
export function registerFreshnessInvalidator(invalidate: ((writer: string) => Promise<void>) | null): void {
  freshnessInvalidator = invalidate;
}

/** Mide solo el vaciado local. La frescura en PostgreSQL sigue en segundo plano. */
export async function bindCacheInvalidation<T>(work: () => Promise<T>): Promise<{ result: T; cacheInvalidationMs: number }> {
  const clock = { ms: 0 };
  const result = await invalidationClock.run(clock, work);
  return { result, cacheInvalidationMs: clock.ms };
}

export function clearCalibrationReadCache(writer = 'github'): void {
  const started = Date.now();
  generation += 1;
  stored.clear();
  const invalidate = freshnessInvalidator;
  const clock = invalidationClock.getStore();
  if (clock) clock.ms += Date.now() - started;
  if (!invalidate) return;
  void invalidate(writer).catch(() => undefined);
}

export async function readCalibrationCached(
  path: string,
  load: () => Promise<string | null>,
  clock: () => number = Date.now,
): Promise<string | null> {
  const hit = stored.get(path);
  if (hit && hit.expiresAt > clock()) return hit.value;
  const pending = flying.get(path);
  if (pending) return pending;
  const seen = generation;
  const promise = load()
    .then((value) => {
      if (seen === generation) stored.set(path, { expiresAt: clock() + CALIBRATION_READ_CACHE_TTL_MS, value });
      return value;
    })
    .finally(() => {
      if (flying.get(path) === promise) flying.delete(path);
    });
  flying.set(path, promise);
  return promise;
}
