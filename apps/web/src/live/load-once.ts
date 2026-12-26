/** Shares an in-flight or resolved chunk load across early preloaders and lazy
 * mounts. Rejections are cleared by default so transient network failures or
 * failed background prefetches never poison a later tap; pass `keepFailure`
 * only where the chunk appends a stylesheet (such as `learningPages`). */
export function loadOnce<T>(
  load: () => Promise<T>,
  options?: { readonly keepFailure?: boolean },
) {
  let loading: Promise<T> | undefined;
  return () => {
    if (!loading) {
      const pending = load();
      loading = pending;
      if (!options?.keepFailure) {
        pending.catch(() => {
          if (loading === pending) loading = undefined;
        });
      }
    }
    return loading;
  };
}
