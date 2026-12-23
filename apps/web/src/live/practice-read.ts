// One budget covers the response body and any account checks around the read.
// An uncertain write must retain its original lifecycle and request identity.
export const readBudgetMs = 25_000;
export function practiceReadSignal(parent?: AbortSignal | null) {
  const deadline = AbortSignal.timeout(readBudgetMs);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}
