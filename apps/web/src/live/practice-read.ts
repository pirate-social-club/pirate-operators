// One budget covers the response body and any account checks around the read.
// An uncertain write must retain its original lifecycle and request identity.
export function practiceReadSignal(parent?: AbortSignal | null) {
  const deadline = AbortSignal.timeout(25_000);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}
