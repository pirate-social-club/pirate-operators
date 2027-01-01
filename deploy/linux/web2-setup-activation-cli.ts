#!/usr/bin/env node
/** Strictly read-only CLI for deriving verified setup authority and activation
 * proof from installed records and the durable attended delivery receipt.
 * Zero mutations, zero network calls, zero secrets in output or errors. */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CommunityError, insist } from "../../packages/community/common.ts";
import {
  verifyWeb2SetupActivation,
  verifyWeb2SetupAuthority,
  type ExpectedSetupIdentity,
} from "./web2-setup-activation.ts";

export interface ParsedSetupActivationCliArgs {
  action: "authority" | "activation";
  installation: string;
  expected: ExpectedSetupIdentity;
}

export function parseSetupActivationCliArgs(argv: readonly string[]): ParsedSetupActivationCliArgs {
  if (process.env.NODE_PATH || process.env.NODE_OPTIONS) {
    throw new CommunityError("ambient_node_loader_refused", 409);
  }
  const { values, tokens } = parseArgs({
    args: [...argv],
    tokens: true,
    strict: true,
    allowPositionals: false,
    options: {
      action: { type: "string" },
      installation: { type: "string" },
      "installation-id": { type: "string" },
      origin: { type: "string" },
      "community-id": { type: "string" },
      controller: { type: "string" },
      publisher: { type: "string" },
      "release-source-head": { type: "string" },
      "release-artifact-digest": { type: "string" },
      commitment: { type: "string" },
      revision: { type: "string" },
      now: { type: "string" },
      "issuer-digest": { type: "string" },
      "provision-dir": { type: "string" },
      "unit-sha256": { type: "string" },
    },
  });
  insist(
    tokens.length === Object.keys(values).length &&
      (values.action === "authority" || values.action === "activation") &&
      typeof values.installation === "string" &&
      typeof values["installation-id"] === "string" &&
      typeof values.origin === "string" &&
      typeof values["community-id"] === "string" &&
      typeof values.controller === "string" &&
      typeof values.publisher === "string" &&
      typeof values["release-source-head"] === "string" &&
      typeof values["release-artifact-digest"] === "string" &&
      typeof values.commitment === "string" &&
      (values.revision === "1" || values.revision === "2") &&
      typeof values.now === "string" &&
      /^[1-9][0-9]{0,12}$/.test(values.now),
    "invalid_cli_arguments",
    400,
  );
  const expected: ExpectedSetupIdentity = {
    installationId: values["installation-id"],
    origin: values.origin,
    communityId: values["community-id"].toLowerCase(),
    controller: values.controller.toLowerCase(),
    publisher: values.publisher.toLowerCase(),
    releaseSourceHead: values["release-source-head"].toLowerCase(),
    releaseArtifactDigest: values["release-artifact-digest"].toLowerCase(),
    commitment: values.commitment.toLowerCase(),
    revision: values.revision === "2" ? 2 : 1,
    nowSeconds: Number(values.now),
    ...(values["issuer-digest"] !== undefined ? { issuerDigest: values["issuer-digest"].toLowerCase() } : {}),
    ...(values["provision-dir"] !== undefined ? { provisionDir: values["provision-dir"] } : {}),
    ...(values["unit-sha256"] !== undefined ? { unitSha256: values["unit-sha256"].toLowerCase() } : {}),
  };
  return {
    action: values.action,
    installation: values.installation,
    expected,
  };
}

async function main() {
  process.umask(0o077);
  const parsed = parseSetupActivationCliArgs(process.argv.slice(2));
  const result =
    parsed.action === "authority"
      ? await verifyWeb2SetupAuthority(parsed.installation, parsed.expected)
      : await verifyWeb2SetupActivation(parsed.installation, parsed.expected);
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    const code =
      error instanceof CommunityError && /^[a-z][a-z0-9_]{2,96}$/.test(error.code)
        ? error.code
        : "activation_unconfirmed";
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  }
}
