import { DEV, OBSERVE } from "solid-js";
import { afterAll, afterEach } from "vitest";

// Observe the runtime directly, even when a test spies on console.warn.
// Throw from a hook so Solid or a component error boundary cannot swallow it.
if (!DEV || !OBSERVE) throw new Error("Component tests require Solid development diagnostics");
let failure: Error | undefined;
const unsubscribe = OBSERVE.diagnostics.subscribe(({ code, message }) => {
  if (code === "NO_OWNER_CLEANUP") failure ??= new Error(message);
});

function checkCleanup() {
  const error = failure;
  failure = undefined;
  if (error) throw error;
}

afterEach(checkCleanup);
afterAll(() => {
  unsubscribe();
  checkCleanup();
});
