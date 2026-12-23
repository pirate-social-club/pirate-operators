#!/usr/bin/env node
/** The commands from signing to `ready`, in one process with one check of the installed release.
 *
 * web2-host-setup-cli.py starts this as the service account, sends one JSON array per line, the program and its
 * arguments, and gets one JSON line back. It ends when its input ends.
 *
 * The first command that needs the installed release checks every file of it. The commands after it rely on that. The
 * result is only in this process's memory, so a stopped and continued setup checks again. The release belongs to the
 * service account. Whoever holds that account can change it after any check, so repeated checks only narrow the time,
 * and during setup only our own already checked code runs under it. The key agent and the service launcher are not
 * here: each checks for itself. */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createInstalledArtifactVerificationScope, type InstalledArtifactVerificationScope } from "./installed-release.ts";
import { runWeb2HostAgentCli } from "./web2-host-agent-cli.ts";
import { runWeb2HostIssuerCli } from "./web2-host-issuer-cli.ts";
import { runWeb2HostProvisionCli } from "./web2-host-provision-cli.ts";

type Program = (args: readonly string[], io: {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  verificationScope: InstalledArtifactVerificationScope;
}) => Promise<{ ok: boolean }>;

const PROGRAMS = new Map<unknown, { actions: readonly string[]; run: Program }>([
  ["web2-host-issuer-cli.ts", { actions: ["sign"], run: runWeb2HostIssuerCli }],
  ["web2-host-provision-cli.ts", { actions: ["verify-shutdown", "provision"], run: runWeb2HostProvisionCli }],
  ["web2-host-agent-cli.ts", { actions: ["emit-unit", "verify-unit"], run: runWeb2HostAgentCli }],
]);

/** One request. The reply holds what the program alone would have written to its two outputs. */
export async function answerWeb2HostSession(line: string, verificationScope: InstalledArtifactVerificationScope) {
  let out = "", err = "";
  const refused = { ok: false, out: "", err: '{"error":"web2_host_session_request_refused"}\n' };
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return refused;
  }
  if (!Array.isArray(request) || !request.every(value => typeof value === "string")) return refused;
  const [name, ...args] = request as string[], program = PROGRAMS.get(name), action = args.indexOf("--action");
  if (!program || action < 0 || args.lastIndexOf("--action") !== action || !program.actions.includes(args[action + 1] ?? "")) return refused;
  // The check of the release reports its duration through console.error.
  const before = console.error;
  console.error = (...values: unknown[]) => { err += values.map(String).join(" ") + "\n"; };
  try {
    const { ok } = await program.run(args, { stdout: text => { out += text; }, stderr: text => { err += text; }, verificationScope });
    return { ok, out, err };
  } finally {
    console.error = before;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scope = createInstalledArtifactVerificationScope();
  for await (const line of createInterface({ input: process.stdin }))
    process.stdout.write(JSON.stringify(await answerWeb2HostSession(line, scope)) + "\n");
}
