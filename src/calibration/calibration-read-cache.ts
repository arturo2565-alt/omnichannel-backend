/**
 * Las consultas del Centro leen el mismo archivo muchas veces: el resumen y
 * el listado corren juntos, y cada foto vuelve a abrir el expediente.
 * Esta memoria dura unos segundos, no guarda errores y se vacía al escribir.
 */

export const CALIBRATION_READ_CACHE_TTL_MS = 20_000;

type Entry = { expiresAt: number; value: string | null };

const stored = new Map<string, Entry>();
const flying = new Map<string, Promise<string | null>>();
let generation = 0;

let freshnessInvalidator: ((writer: string) => Promise<void>) | null = null;

/** El proceso que escribe en GitHub avisa a las demás réplicas. Sin registro, solo se vacía esta memoria. */
export function registerFreshnessInvalidator(invalidate: ((writer: string) => Promise<void>) | null): void {
  freshnessInvalidator = invalidate;
}

export function clearCalibrationReadCache(writer = 'github'): void {
  generation += 1;
  stored.clear();
  const invalidate = freshnessInvalidator;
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
