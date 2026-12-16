#!/usr/bin/env node
/**
 * Shows and answers the questions of harness/wizard-operator-launch.ts. It is
 * offline and touches no browser.
 *
 * Usage:
 *   node harness/wizard-operator-answer.ts DIRECTORY
 *     Prints the question that is waiting now, or null. This works after the
 *     event output has been lost. It also prints the time left on the
 *     enrollment approval while that matters, and both signer addresses while
 *     they have to be compared.
 *   node harness/wizard-operator-answer.ts DIRECTORY REQUEST CHECKPOINT
 *     Reads the answer from stdin as one JSON object.
 *   node harness/wizard-operator-answer.ts DIRECTORY REQUEST CHECKPOINT --code
 *     Only for pair-again. Reads the new pairing code from stdin and passes it
 *     to the running tool in memory. The code is not saved or printed.
 *
 * DIRECTORY is the handoff directory of the run. An answer never contains a
 * key, a code or an address.
 *
 * The DNS hold is different. Answer it with the dns-ready command of
 * harness/wizard-driver-handoff-cli.ts.
 */
import { join } from "node:path";
import { createJSON, privateDirectory, safeId } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { sendCode } from "./wizard-operator-pair-code.ts";
import { MAX_RECORD_BYTES, pendingQuestion } from "./wizard-operator-pair-record.ts";

async function main([directory, request, checkpoint, mode, ...rest]: string[]): Promise<object> {
  if (!directory?.startsWith("/")) throw Error("arguments_invalid");
  if (request === undefined) return { pending: await pendingQuestion(directory) };
  if (!safeId(request) || !checkpoint || (mode !== undefined && mode !== "--code") || rest.length > 0)
    throw Error("arguments_invalid");
  await privateDirectory(directory);
  const question = await readPrivateJSON<Record<string, unknown>>(join(directory, request + ".json"), MAX_RECORD_BYTES);
  if (hashJson(question) !== checkpoint) throw Error("checkpoint_mismatch");
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 4_096) throw Error("answer_invalid");
  }
  if (mode === "--code") {
    if (question.step !== "pair-again") throw Error("arguments_invalid");
    await sendCode(directory, request, checkpoint, raw.trim());
    return { answered: true };
  }
  const answer = JSON.parse(raw) as unknown;
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) throw Error("answer_invalid");
  await createJSON(directory, request + "-ready", { checkpoint, answer });
  return { answered: true };
}

process.umask(0o077);
try {
  process.stdout.write(JSON.stringify(await main(process.argv.slice(2))) + "\n");
} catch (error) {
  // Parser errors can quote the input.
  const code = (error as NodeJS.ErrnoException).code === "EEXIST" ? "already_answered" : "answer_refused";
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  process.exitCode = 2;
}
