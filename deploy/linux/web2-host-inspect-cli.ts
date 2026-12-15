#!/usr/bin/env node
/** Strictly read-only CLI for inspecting an installed Linux Web2 host and
 * optional publication job. Offline by default; --chain-read opts into
 * read-only safe-head and receipt-slot verification via the installed backend
 * rpcTransportUrl only. Zero mutations, zero secrets in output or errors. */
import { fstatSync, readlinkSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectWeb2Host, Web2HostInspectError } from "./web2-host-inspect.ts";
import {
  parseRuntimeCommunitySession,
  readContinuityBaselineFile,
} from "./web2-host-inspect-continuity.ts";

const BYTES32_RE = /^0x[0-9a-f]{64}$/i;

export interface ParsedInspectCliArgs {
  configurationFile: string;
  jobId?: string;
  chainRead: boolean;
  continuity: boolean;
  baselineFile?: string;
  samplePostId?: string;
  authSessionStdin: boolean;
}

export function parseInspectCliArgs(argv: readonly string[]): ParsedInspectCliArgs {
  if (process.env.NODE_PATH || process.env.NODE_OPTIONS) {
    throw new Error("ambient_node_loader_refused");
  }
  let configurationFile: string | undefined;
  let jobId: string | undefined;
  let chainRead = false;
  let continuity = false;
  let continuityFlag = false;
  let baselineFile: string | undefined;
  let samplePostId: string | undefined;
  let authSessionStdin = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--job") {
      const next = argv[++i];
      if (!next || next.startsWith("-") || jobId !== undefined) {
        throw new Error("invalid_cli_arguments");
      }
      jobId = next;
    } else if (arg === "--chain-read") {
      if (chainRead) throw new Error("invalid_cli_arguments");
      chainRead = true;
    } else if (arg === "--continuity") {
      if (continuityFlag) throw new Error("invalid_cli_arguments");
      continuityFlag = true;
      continuity = true;
    } else if (arg === "--baseline") {
      const next = argv[++i];
      if (
        !next ||
        next.startsWith("-") ||
        baselineFile !== undefined ||
        !isAbsolute(next) ||
        normalize(next) !== next ||
        next === "/"
      ) {
        throw new Error("invalid_cli_arguments");
      }
      baselineFile = next;
      continuity = true;
    } else if (arg === "--sample-post") {
      const next = argv[++i];
      if (!next || !BYTES32_RE.test(next) || samplePostId !== undefined) {
        throw new Error("invalid_cli_arguments");
      }
      samplePostId = next.toLowerCase();
    } else if (arg === "--auth-session-stdin") {
      if (authSessionStdin) throw new Error("invalid_cli_arguments");
      authSessionStdin = true;
    } else if (arg.startsWith("-")) {
      throw new Error("invalid_cli_arguments");
    } else if (configurationFile === undefined) {
      configurationFile = arg;
    } else {
      throw new Error("invalid_cli_arguments");
    }
  }
  if ((authSessionStdin || samplePostId !== undefined) && !continuity) {
    throw new Error("invalid_cli_arguments");
  }
  if (
    !configurationFile ||
    !isAbsolute(configurationFile) ||
    normalize(configurationFile) !== configurationFile ||
    configurationFile === "/"
  ) {
    throw new Error("invalid_cli_arguments");
  }
  return {
    configurationFile,
    ...(jobId !== undefined ? { jobId } : {}),
    chainRead,
    continuity,
    ...(baselineFile !== undefined ? { baselineFile } : {}),
    ...(samplePostId !== undefined ? { samplePostId } : {}),
    authSessionStdin,
  };
}

async function readBoundedStdin(maxBytes = 4096): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Web2HostInspectError(
      "continuity_auth_invalid",
      "cli",
      "stdin",
      "Runtime session stdin must be an anonymous pipe, not a terminal.",
    );
  }
  let stat;
  try {
    stat = fstatSync(0);
  } catch {
    throw new Web2HostInspectError(
      "continuity_auth_invalid",
      "cli",
      "stdin",
      "Unable to verify runtime session stdin descriptor.",
    );
  }
  if (!stat.isFIFO()) {
    throw new Web2HostInspectError(
      "continuity_auth_invalid",
      "cli",
      "stdin",
      "Runtime session stdin must be an anonymous pipe, not a file.",
    );
  }
  let fdTarget: string;
  try {
    fdTarget = readlinkSync("/proc/self/fd/0");
  } catch {
    throw new Web2HostInspectError(
      "continuity_auth_invalid",
      "cli",
      "stdin",
      "Unable to verify anonymous pipe identity on stdin.",
    );
  }
  if (!/^pipe:\[\d+\]$/.test(fdTarget)) {
    throw new Web2HostInspectError(
      "continuity_auth_invalid",
      "cli",
      "stdin",
      "Runtime session stdin must be an anonymous pipe, not a named FIFO.",
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Web2HostInspectError(
        "continuity_auth_invalid",
        "cli",
        "stdin",
        "Runtime session stdin payload exceeded size limit.",
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let parsed: ParsedInspectCliArgs;
  try {
    parsed = parseInspectCliArgs(process.argv.slice(2));
  } catch (err) {
    const code =
      err instanceof Error && err.message === "ambient_node_loader_refused"
        ? "ambient_node_loader_refused"
        : "invalid_cli_arguments";
    process.stdout.write(
      JSON.stringify({
        ok: false,
        code,
        stage: "cli",
        field: "argv",
        usage:
          "web2-host-inspect-cli.ts <absolute-web2-local-installation.json> [--job <id>] [--chain-read] [--continuity] [--baseline <abs-path>] [--sample-post <bytes32>] [--auth-session-stdin]",
      }) + "\n",
    );
    process.exitCode = 1;
    return;
  }

  try {
    const baseline = parsed.baselineFile
      ? await readContinuityBaselineFile(parsed.baselineFile)
      : undefined;
    const runtimeSession = parsed.authSessionStdin
      ? parseRuntimeCommunitySession(await readBoundedStdin())
      : undefined;
    const report = await inspectWeb2Host({
      configurationFile: parsed.configurationFile,
      ...(parsed.jobId !== undefined ? { jobId: parsed.jobId } : {}),
      chainRead: parsed.chainRead,
      ...(parsed.continuity
        ? {
            continuity: {
              enabled: true,
              ...(baseline !== undefined ? { baseline } : {}),
              ...(parsed.samplePostId !== undefined ? { samplePostId: parsed.samplePostId } : {}),
              ...(parsed.authSessionStdin ? { authRequested: true, runtimeSession } : {}),
            },
          }
        : {}),
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    process.exitCode = report.continuityDiff && !report.continuityDiff.matched ? 2 : 0;
  } catch (err) {
    if (err instanceof Web2HostInspectError) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          code: err.code,
          stage: err.stage,
          field: err.field,
          explanation: err.message,
        }) + "\n",
      );
    } else {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          code: "inspection_refused",
          stage: "inspect",
          field: "host",
          explanation: "Inspection failed closed due to an unexpected local error.",
        }) + "\n",
      );
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
