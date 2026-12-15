#!/usr/bin/env node
/** Strictly read-only CLI for inspecting an installed Linux Web2 host and
 * optional publication job. Offline by default; --chain-read opts into
 * read-only safe-head and receipt-slot verification via the installed backend
 * rpcTransportUrl only. Zero mutations, zero secrets in output or errors. */
import { isAbsolute, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectWeb2Host, Web2HostInspectError } from "./web2-host-inspect.ts";

export interface ParsedInspectCliArgs {
  configurationFile: string;
  jobId?: string;
  chainRead: boolean;
}

export function parseInspectCliArgs(argv: readonly string[]): ParsedInspectCliArgs {
  if (process.env.NODE_PATH || process.env.NODE_OPTIONS) {
    throw new Error("ambient_node_loader_refused");
  }
  let configurationFile: string | undefined;
  let jobId: string | undefined;
  let chainRead = false;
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
    } else if (arg.startsWith("-")) {
      throw new Error("invalid_cli_arguments");
    } else if (configurationFile === undefined) {
      configurationFile = arg;
    } else {
      throw new Error("invalid_cli_arguments");
    }
  }
  if (
    !configurationFile ||
    !isAbsolute(configurationFile) ||
    normalize(configurationFile) !== configurationFile ||
    configurationFile === "/"
  ) {
    throw new Error("invalid_cli_arguments");
  }
  return { configurationFile, ...(jobId !== undefined ? { jobId } : {}), chainRead };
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
          "web2-host-inspect-cli.ts <absolute-web2-local-installation.json> [--job <id>] [--chain-read]",
      }) + "\n",
    );
    process.exitCode = 1;
    return;
  }

  try {
    const report = await inspectWeb2Host(parsed);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    process.exitCode = 0;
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
