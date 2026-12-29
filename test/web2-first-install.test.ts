import assert from "node:assert/strict";
import test from "node:test";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";
import { firstInstall } from "./fixtures/web2-first-install.ts";

for (const [mode, feature] of [["primary", "live"], ["ordinary", "live"], ["primary", "base"], ["closed", "live"],
  ["playback-pair", "live"], ["playback-reservation", "live"], ["playback-authority", "live"],
  ["member", "live"], ["member-fresh", "live"], ["member-unconfirmed", "live"], ["member-conflict", "live"],
  ["member-approved", "live"], ["member-local", "live"], ["member-pause", "live"], ["member-key", "live"],
  ["member-visits", "live"], ["member-pointer", "live"], ["member-reentry", "live"], ["member-resume", "live"],
  ["member-resolver", "live"], ["member-preset", "live"],
  ["member-visible", "live"], ["member-empty", "live"], ["member-approved", "all"],
  ...["first", "retry"].flatMap(stage => ["self", "dot", "dots", "ipns", "rpc"].map(field =>
    [`member-${stage}-${field}`, "live"])),
  ["validFrom", "live"], ["expiresAt", "live"], ["metadata", "live"],
  ["closure", "live"], ["freshness", "live"],
  ["services", "live"], ["funding", "live"], ["publisher", "live"], ["plan", "live"],
  ["receipt", "live"], ["before-prepare", "live"], ["after-prepare", "live"], ["saved-commitment", "live"]]) {
  test(`first install order and recovery with ${mode} ${feature}`, { timeout: mode.startsWith("member") ? 150_000 : 30_000 }, async t => {
    if (mode.startsWith("member") && process.getuid!() === 0) {
      const run = await lowPortNamespace(t, 120000);
      assert(run);
      const report = await run(80, "--test", "--test-reporter=tap", `--test-name-pattern=with ${mode} ${feature}$`, import.meta.filename);
      assert.match(report, /# pass 1/);
      t.diagnostic(report);
      return;
    }
    await firstInstall(t, mode, feature);
  });
}
