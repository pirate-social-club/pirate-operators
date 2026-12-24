/** The boot selector reads every release file and then starts the service. This
 * tells the service what was read, so that one start reads the files once. The
 * pipe has no name: only the process that starts the service can write to it. */
import assert from "node:assert/strict";
import type { ChildProcess, StdioOptions } from "node:child_process";
import { closeSync, fstatSync, readFileSync } from "node:fs";
import type { Writable } from "node:stream";
import {
  acceptVerifiedArtifacts,
  createInstalledArtifactVerificationScope,
  handOverVerifiedArtifacts,
  type InstalledArtifactVerificationScope,
} from "./installed-release.ts";

const VARIABLE = "PIRATE_WEB2_VERIFIED_PIPE", FD = 3;

export function createStartHandover() {
  const scope = createInstalledArtifactVerificationScope();
  return {
    scope,
    env: { [VARIABLE]: String(FD) },
    stdio: ["inherit", "inherit", "inherit", "pipe"] satisfies StdioOptions,
    send(child: ChildProcess) {
      const pipe = child.stdio[FD] as Writable;
      pipe.on("error", () => {}); // The service ended early. Its exit is reported elsewhere.
      pipe.end(handOverVerifiedArtifacts(scope));
    },
  };
}

/** Without a selector, or if it ended early, the service checks everything itself. */
export function acceptStartHandover(scope: InstalledArtifactVerificationScope) {
  if (process.env[VARIABLE] !== String(FD)) return;
  delete process.env[VARIABLE];
  const info = fstatSync(FD);
  // Node connects its children with a socket pair. A file is not from the selector.
  assert(info.isSocket() || info.isFIFO(), "web2_start_handover_invalid");
  try {
    const text = readFileSync(FD, "utf8");
    if (text) acceptVerifiedArtifacts(scope, text);
  } finally {
    closeSync(FD);
  }
}

/** For one later read of the same process that only observes: it compares every
 * path with what the start read, and reads all bytes only if one moved. */
export function scopeAfterStart(start: InstalledArtifactVerificationScope) {
  const scope = createInstalledArtifactVerificationScope();
  acceptVerifiedArtifacts(scope, handOverVerifiedArtifacts(start));
  return scope;
}
