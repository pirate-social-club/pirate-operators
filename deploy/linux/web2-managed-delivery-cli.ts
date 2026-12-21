#!/usr/bin/env node
/** Host-only counterpart to the deliver action in harness/managed-install-cli.ts. */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { attendedCommand, type AttendedReceiver } from "./web2-attended-import.ts";
import { deliver, type Recipient } from "../../harness/managed-install-host.ts";
import { CommunityError, hashJson, insist } from "../../packages/community/common.ts";
import { managedDigest } from "../../packages/release/managed-publishing-admission.ts";
import { readPrivateJSON } from "./installed-records.ts";

async function main() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      action: { type: "string" },
      config: { type: "string" },
      commitment: { type: "string" },
      packet: { type: "string" },
      "seal-digest": { type: "string" },
    },
  });
  insist(tokens.length === Object.keys(values).length && (values.action === "deliver" ||
    values.action === "stage-attended" || values.action === "read-attended") &&
    values.config && values.packet && values.commitment && values["seal-digest"], "install_arguments_required");
  const commitment = managedDigest(values.commitment);
  const target = await readPrivateJSON<Recipient | AttendedReceiver>(values.config);
  insist(hashJson(target) === commitment, "install_receiver_changed", 409);
  const expected = managedDigest(values["seal-digest"]);
  if (values.action === "deliver") return deliver(target as Recipient, values.packet, expected);
  return attendedCommand(values.action, target as AttendedReceiver, commitment, values.packet, expected);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    process.stdout.write(JSON.stringify(await main()) + "\n");
  } catch (error) {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,80}$/.test(error.code)
      ? error.code : "install_unconfirmed";
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  }
}
