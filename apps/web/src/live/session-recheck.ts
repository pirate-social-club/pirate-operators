// Shared 401 session recheck hook registered by live entry; no-op in isolated tests/stories.
let sessionRecheck: (() => Promise<void>) | null = null;
let rechecking: Promise<void> | null = null;

export function setSessionRecheck(check: (() => Promise<void>) | null) {
  sessionRecheck = check;
  if (!check) rechecking = null;
}

export function recheckSessionOn401(): Promise<void> {
  if (!sessionRecheck) return Promise.resolve();
  if (rechecking) return rechecking;
  const run = Promise.resolve().then(() => sessionRecheck?.()).catch(() => {}).finally(() => {
    if (rechecking === run) rechecking = null;
  });
  return (rechecking = run);
}
