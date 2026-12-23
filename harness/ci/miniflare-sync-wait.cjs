// Miniflare 4.20260730.0, the last 4.x release, can lose step with its helper
// thread. A synchronous D1 call sleeps until the helper sets a flag and rings.
// A late ring of the previous call can wake the next one before its reply
// exists; then "message?.id === id" fails, and every later call of that
// instance receives the reply before its own. Fixed upstream in 5.20260916
// (cloudflare/workers-sdk#15552). Until then a wait without a time limit ends
// here only once the value has really changed. Delete this file with that upgrade.
"use strict";
const { isMainThread } = require("node:worker_threads");

if (isMainThread) {
  const wait = Atomics.wait;
  Atomics.wait = (array, index, value, timeout) => {
    if (timeout !== undefined) return wait(array, index, value, timeout);
    for (;;) {
      const woken = wait(array, index, value);
      if (woken !== "ok" || Atomics.load(array, index) !== value) return woken;
    }
  };
  // Some tests compare these flags or hand them to a child, so leave no trace.
  const flag = `--require=${__filename}`;
  process.execArgv = process.execArgv.filter((given) => given !== flag);
}
