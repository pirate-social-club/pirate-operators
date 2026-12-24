import test from "node:test";
test("x", () => console.log("PATCHED", !/native code/.test(Function.prototype.toString.call(Atomics.wait))));
