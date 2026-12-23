#!/usr/bin/env node
/** Thin operator CLI wrapper for the dedicated nonfunded Linux Web2 fresh-host
 * Ed25519 issuer. Zero side effects on module import; guards duplicate and
 * incompatible flags and redacts top-level errors. */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import type { InstalledArtifactVerificationScope } from "./installed-release.ts";
import {
  initWeb2HostIssuer,
  readWeb2HostIssuerPublic,
  signWeb2HostProvisionAttempt,
} from "./web2-host-issuer.ts";

export type Web2HostIssuerAction = "init" | "public" | "sign";

export interface ParsedWeb2HostIssuerCliArgs {
  action: Web2HostIssuerAction;
  issuerDir: string;
  keyId?: string;
  excludeRoots: string[];
  provisionConfigFile?: string;
  attemptId?: string;
  expectedCommitmentDigest?: string;
  bootstrapOutFile?: string;
  bindingPolicyOutFile?: string;
}

const USAGE =
  "usage: web2-host-issuer-cli.ts --action <init|public|sign> --issuer-dir <abs-dir> [--key-id <id> --exclude-root <abs-path> [--exclude-root <abs-path>]...] [--provision-config <abs-json> --attempt <id> --commitment <hex64> --bootstrap-out <abs-json> --binding-policy-out <abs-json>]";

const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,96}$/;

export function redactIssuerCliError(error: unknown): string {
  if (error instanceof Error) {
    if (SAFE_ERROR_CODE.test(error.message)) return error.message;
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === "string" && /^[A-Z0-9_]{2,32}$/.test(errno)) {
      return `web2_issuer_fs_${errno.toLowerCase()}`;
    }
  }
  return "web2_issuer_failed";
}

export function parseWeb2HostIssuerArgs(args: readonly string[]): ParsedWeb2HostIssuerCliArgs {
  let action: string | undefined;
  let issuerDir: string | undefined;
  let keyId: string | undefined;
  const excludeRoots: string[] = [];
  let provisionConfigFile: string | undefined;
  let attemptId: string | undefined;
  let expectedCommitmentDigest: string | undefined;
  let bootstrapOutFile: string | undefined;
  let bindingPolicyOutFile: string | undefined;
  const seen = new Set<string>();

  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    assert(typeof flag === "string" && flag.startsWith("--"), "web2_issuer_cli_args_invalid");
    if (flag !== "--exclude-root") {
      assert(!seen.has(flag), "web2_issuer_cli_duplicate_flag");
      seen.add(flag);
    }
    assert(typeof value === "string" && value.length > 0 && !value.startsWith("--"), "web2_issuer_cli_args_invalid");
    if (flag === "--action") action = value;
    else if (flag === "--issuer-dir") issuerDir = value;
    else if (flag === "--key-id") keyId = value;
    else if (flag === "--exclude-root") excludeRoots.push(value);
    else if (flag === "--provision-config") provisionConfigFile = value;
    else if (flag === "--attempt") attemptId = value;
    else if (flag === "--commitment") expectedCommitmentDigest = value;
    else if (flag === "--bootstrap-out") bootstrapOutFile = value;
    else if (flag === "--binding-policy-out") bindingPolicyOutFile = value;
    else assert.fail("web2_issuer_cli_args_invalid");
  }

  assert(
    typeof issuerDir === "string" &&
      issuerDir.startsWith("/") &&
      (action === "init" || action === "public" || action === "sign"),
    "web2_issuer_cli_args_invalid",
  );

  const hasSignOpts =
    provisionConfigFile !== undefined ||
    attemptId !== undefined ||
    expectedCommitmentDigest !== undefined ||
    bootstrapOutFile !== undefined ||
    bindingPolicyOutFile !== undefined;

  if (action === "init") {
    assert(!hasSignOpts, "web2_issuer_cli_incompatible_option");
    assert(typeof keyId === "string" && keyId.length > 0 && excludeRoots.length > 0, "web2_issuer_cli_args_invalid");
  } else if (action === "public") {
    assert(keyId === undefined && excludeRoots.length === 0 && !hasSignOpts, "web2_issuer_cli_incompatible_option");
  } else {
    assert(keyId === undefined && excludeRoots.length === 0, "web2_issuer_cli_incompatible_option");
    assert(
      provisionConfigFile?.startsWith("/") &&
        typeof attemptId === "string" &&
        typeof expectedCommitmentDigest === "string" &&
        bootstrapOutFile?.startsWith("/") &&
        bindingPolicyOutFile?.startsWith("/"),
      "web2_issuer_cli_args_invalid",
    );
  }

  return {
    action,
    issuerDir,
    ...(keyId ? { keyId } : {}),
    excludeRoots,
    ...(provisionConfigFile ? { provisionConfigFile } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(expectedCommitmentDigest ? { expectedCommitmentDigest } : {}),
    ...(bootstrapOutFile ? { bootstrapOutFile } : {}),
    ...(bindingPolicyOutFile ? { bindingPolicyOutFile } : {}),
  };
}

export async function runWeb2HostIssuerCli(
  args: readonly string[],
  io: { stdout?: (line: string) => void; stderr?: (line: string) => void; verificationScope?: InstalledArtifactVerificationScope } = {},
) {
  const writeOut = io.stdout ?? ((line: string) => process.stdout.write(line));
  const writeErr = io.stderr ?? ((line: string) => process.stderr.write(line));
  try {
    const parsed = parseWeb2HostIssuerArgs(args);
    let result: unknown;
    if (parsed.action === "init") {
      result = await initWeb2HostIssuer({
        issuerDir: parsed.issuerDir,
        keyId: parsed.keyId!,
        excludeRoots: parsed.excludeRoots,
      });
    } else if (parsed.action === "public") {
      result = await readWeb2HostIssuerPublic(parsed.issuerDir);
    } else {
      result = await signWeb2HostProvisionAttempt({
        issuerDir: parsed.issuerDir,
        provisionConfigFile: parsed.provisionConfigFile!,
        attemptId: parsed.attemptId!,
        expectedCommitmentDigest: parsed.expectedCommitmentDigest!,
        bootstrapOutFile: parsed.bootstrapOutFile!,
        bindingPolicyOutFile: parsed.bindingPolicyOutFile!,
        ...(io.verificationScope ? { verificationScope: io.verificationScope } : {}),
      });
    }
    writeOut(JSON.stringify(result) + "\n");
    return { ok: true as const, result };
  } catch (error) {
    const code = redactIssuerCliError(error);
    writeErr(
      JSON.stringify({
        error: code,
        ...(code === "web2_issuer_cli_args_invalid" ? { usage: USAGE } : {}),
      }) + "\n",
    );
    return { ok: false as const, error: code };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outcome = await runWeb2HostIssuerCli(process.argv.slice(2));
  if (!outcome.ok) process.exitCode = 1;
}
