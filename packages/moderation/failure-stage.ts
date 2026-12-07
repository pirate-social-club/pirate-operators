// Records where a thrown error left a bounded step, without wrapping or
// rewriting the error. Callers keep their existing error handling; only
// diagnostics read the stage back.
const stages = new WeakMap<object, string>();

/** The innermost stage wins: an error already marked deeper keeps its stage. */
export async function atStage<T>(
  stage: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (typeof error === "object" && error !== null && !stages.has(error))
      stages.set(error, stage);
    throw error;
  }
}

/** The synchronous form of atStage, for a check that must not yield. */
export function atStageSync<T>(stage: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (typeof error === "object" && error !== null && !stages.has(error))
      stages.set(error, stage);
    throw error;
  }
}

export function failedStage(error: unknown): string | null {
  return typeof error === "object" && error !== null
    ? (stages.get(error) ?? null)
    : null;
}
