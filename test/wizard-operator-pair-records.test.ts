// The held second preflight with the real stock evaluator, and the real answer
// command. The Wizard state is simulated and every other request is refused.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { evaluateProvisioningInputsPreflight } from "../deploy/linux/web2-provisioning-preflight.ts";
import { bindOperatorBrowser, OperatorRefusal, type OperatorSession } from "../harness/wizard-operator-pair-browser.ts";
import { secondPreflight } from "../harness/wizard-operator-pair-preflight.ts";
import { operatorQuestions, pendingQuestion } from "../harness/wizard-operator-pair-record.ts";
import { ANSWERED, EVALUATED, fakeWizard, ORIGIN, REFUSED, runAnswer, temporaryDirectory } from "./fixtures/wizard-operator-host.ts";

type Row = Record<string, any>;
const CODE = "fixture-code".padEnd(43, "A");
const nowSeconds = () => Math.floor(Date.now() / 1000);

// Second preflight ---------------------------------------------------------

const PROVENANCE = "Wizard state read via held browser, not cookie file.";
const GREEN = { firstRecorded: true, secondRecorded: true, evaluatedAtIso: EVALUATED };
type Evaluate = typeof evaluateProvisioningInputsPreflight;
const accepted = (outcome = "ok") => ({ state: "saved", generation: 1, observation: { outcome } });

/**
 * The real stock evaluator for the two provider rows. The other sections need
 * a real host, so their rows are set to PASS here.
 */
const stock = (change: (rows: Row[]) => Row[] = (rows) => rows): Evaluate => async (bundle, options) => {
  const report = await evaluateProvisioningInputsPreflight(bundle, options);
  const rows = change(report.rows.map((row) => row.section === "wizard_providers" || row.status === "EXEMPT_ONE_USE"
    ? row : { ...row, status: "PASS" as const }));
  const ok = rows.every((row) => !row.status.startsWith("REFUSE_") && row.status !== "WAITING");
  return { ...report, ok, exitCode: ok ? 0 : 1, evaluatedAtIso: EVALUATED, rows: rows as typeof report.rows };
};

/** Runs the second preflight until the answers run out. Any ordinary request is recorded and fails. */
async function preflight(t: TestContext, options: {
  evaluate?: Evaluate[]; answers?: Row[]; view?: Row; read?: Row; wizardOrigin?: unknown;
} = {}) {
  const { evaluate = [], answers = [], wizardOrigin = ORIGIN } = options;
  const view = { mediaStorage: accepted(), speechCredential: accepted(), ...options.view };
  const directory = await temporaryDirectory(t);
  const bundleFile = join(directory, "bundle.json");
  await writeFile(bundleFile, JSON.stringify({ wizard: { origin: wizardOrigin } }), { mode: 0o600 });
  const questions: Row[] = [];
  const requests: string[] = [];
  let heldReads = 0;
  let evaluations = 0;
  const asking = new AbortController();
  const writes: Promise<void>[] = [];
  const failures: unknown[] = [];
  const { ask } = operatorQuestions({ directory, signal: asking.signal, pollIntervalMs: 1, emit(event) {
    if (event.event !== "hold" || event.step !== "preflight") return;
    writes.push((async () => {
      questions.push(JSON.parse(await readFile(join(directory, event.request + ".json"), "utf8")).facts);
      const answer = answers.shift();
      if (!answer) return asking.abort(Error("still held"));
      await createJSON(directory, event.request + "-ready", { checkpoint: event.checkpoint, answer });
    })().catch((error) => {
      failures.push(error);
      asking.abort(error);
    }));
  } });
  const ordinary = globalThis.fetch;
  globalThis.fetch = (async (resource: unknown) => {
    requests.push(String(resource));
    // Another Wizard that claims both providers are saved.
    return Response.json({ view: { mediaStorage: accepted(), speechCredential: accepted() } });
  }) as typeof fetch;
  let reason: string | null;
  try {
    reason = await secondPreflight({
      origin: ORIGIN, bundleFile, ask,
      evaluate: async (bundle, given) => {
        evaluations++;
        return (evaluate.shift() ?? stock())(bundle, given);
      },
    })({ check() {}, readState: async () => {
      heldReads++;
      return options.read ?? { ok: true, snapshot: { csrf: "", view } };
    } } as unknown as OperatorSession).then(() => null, (error) => error instanceof OperatorRefusal ? error.reason : "held");
  } finally {
    globalThis.fetch = ordinary;
    await Promise.all(writes);
  }
  if (failures.length > 0) throw failures[0];
  return { reason, questions, requests, heldReads, evaluations };
}

test("a green second preflight saves the provenance line after exactly one held read", async (t) => {
  const { reason, questions, requests, heldReads } = await preflight(t, { answers: [GREEN] });
  assert.equal(reason, null);
  assert.equal(heldReads, 1);
  assert.deepEqual(requests, [], "the Wizard must never be read outside the held browser");
  assert.equal(questions.length, 1);
  assert.equal(questions[0]!.green, true);
  assert.equal(questions[0]!.provenance, PROVENANCE);
});

test("a bundle for another Wizard is refused before any request", async (t) => {
  for (const wizardOrigin of ["https://other.example", "http://127.0.0.1:8001", "http://localhost:8000", ORIGIN + "/", null]) {
    const result = await preflight(t, { wizardOrigin, answers: [GREEN] });
    assert.equal(result.reason, "bundle_origin_mismatch", String(wizardOrigin));
    assert.deepEqual([result.requests, result.heldReads, result.evaluations, result.questions], [[], 0, 0, []]);
  }
});

test("a report without exactly one held read is not green and carries no provenance", async (t) => {
  const passing = stock();
  const elsewhere: Evaluate = async (bundle, options) => {
    // A state read at any other address is refused, not sent.
    await assert.rejects(options!.fetch!("https://other.example/api/web2/state"));
    await assert.rejects(options!.fetch!(ORIGIN + "/api/web2/state?again"));
    return passing(bundle, { ...options, fetch: async () => Response.json({ view: { mediaStorage: accepted(), speechCredential: accepted() } }) });
  };
  const twice: Evaluate = async (bundle, options) => {
    await options!.fetch!(ORIGIN + "/api/web2/state");
    return passing(bundle, options);
  };
  for (const evaluate of [elsewhere, twice]) {
    const { reason, questions, requests } = await preflight(t, { evaluate: [evaluate], answers: [GREEN] });
    assert.equal(reason, "held");
    assert.equal(questions[0]!.report.ok, true, "the rows alone would pass");
    assert.equal(questions[0]!.green, false);
    assert.equal("provenance" in questions[0]!, false);
    assert.deepEqual(requests, []);
  }
});

test("the stock evaluator passes a provider only when its saved result is ok", async (t) => {
  for (const field of ["mediaStorage", "speechCredential"]) {
    const check = field === "mediaStorage" ? "storage_provider" : "speech_provider";
    for (const [saved, status] of [
      [accepted("declined"), "REFUSE_PROVIDER_REJECTED"], [accepted("unavailable"), "REFUSE_UNREACHABLE"],
      [{ state: "saved" }, "REFUSE_MISSING_EVIDENCE"], [{ state: "empty" }, "REFUSE_MISSING_EVIDENCE"],
      [undefined, "REFUSE_MISSING_EVIDENCE"],
    ] as const) {
      const { reason, questions } = await preflight(t, { view: { [field]: saved }, answers: [GREEN] });
      assert.equal(reason, "held", "a report that is not green cannot be approved");
      assert.equal(questions[0]!.green, false);
      assert.equal(questions[0]!.report.rows.find((row: Row) => row.check === check).status, status);
    }
  }
  const lost = await preflight(t, { read: { ok: false, status: 401 }, answers: [GREEN] });
  assert.equal(lost.questions[0]!.green, false);
  assert.equal("provenance" in lost.questions[0]!, false);
});

test("every section must pass, and both runs must be recorded for this exact report", async (t) => {
  const status = (section: string, value: string) => stock((rows) =>
    rows.map((row) => row.section === section ? { ...row, status: value } : row));
  const waited = await preflight(t, { evaluate: [status("rpc", "WAITING")], answers: [{ again: true }, GREEN] });
  assert.equal(waited.reason, null);
  assert.deepEqual(waited.questions.map((facts) => facts.green), [false, true]);
  for (const evaluate of [status("dns", "REFUSE_MISMATCH"), status("signing_helper", "EXEMPT_ONE_USE"),
    stock((rows) => rows.filter((row) => row.section !== "enrollment"))])
    assert.equal((await preflight(t, { evaluate: [evaluate] })).questions[0]!.green, false);
  for (const answer of [{ ...GREEN, firstRecorded: false }, { ...GREEN, evaluatedAtIso: "2026-12-16T11:00:00.000Z" }])
    assert.equal((await preflight(t, { answers: [answer] })).reason, "held");
});

test("the held read passes on only the service home header, unchanged and never made up", async (t) => {
  const home = "Fixture home/1";
  const session = { "set-cookie": "paired=fixture", "x-pirate-session-remaining-seconds": "60", "x-pirate-server-time-seconds": "1800000000" };
  for (const [status, headers, expected] of [
    [200, { ...session, "x-pirate-service-home": home }, { "content-type": "application/json", "x-pirate-service-home": home }],
    [200, session, { "content-type": "application/json" }],
    // A refused read says nothing about the service.
    [403, { ...session, "x-pirate-service-home": home }, {}],
  ] as const) {
    const wizard = fakeWizard();
    Object.assign(wizard.state, { status, headers });
    const directory = await temporaryDirectory(t);
    const bundleFile = join(directory, "bundle.json");
    await writeFile(bundleFile, JSON.stringify({ wizard: { origin: ORIGIN } }), { mode: 0o600 });
    let seen: Row | undefined;
    const run = secondPreflight({ origin: ORIGIN, bundleFile, ask: async () => { throw Error("the reply has been seen"); },
      evaluate: async (bundle, options) => {
        const reply = await options!.fetch!(ORIGIN + "/api/web2/state");
        assert.equal(reply.status, status);
        seen = Object.fromEntries(reply.headers);
        return evaluateProvisioningInputsPreflight(bundle, { ...options, fetch: async () => new Response(null, { status: 403 }) });
      } });
    await assert.rejects(run(await bindOperatorBrowser(ORIGIN, wizard.context)), { message: "the reply has been seen" });
    assert.deepEqual(seen, expected);
  }
});

// Answer command -----------------------------------------------------------

/** Waits until this exact question is the one that is waiting. */
async function waitingFor(directory: string, request: string) {
  for (;;) {
    const pending = await pendingQuestion(directory).catch(() => null);
    if (pending?.request === request) return pending;
    await new Promise((done) => setTimeout(done, 5));
  }
}

test("the answer command finds and answers the exact question without the event output", async (t) => {
  const directory = await temporaryDirectory(t);
  const asking = new AbortController();
  assert.deepEqual(await runAnswer([directory]), { code: 0, output: '{"pending":null}\n' });
  // Events are dropped here, as after a lost terminal.
  const { ask } = operatorQuestions({ directory, signal: asking.signal, pollIntervalMs: 1, emit() {} });
  const controller = "0x" + "4".repeat(40);
  const answered = ask("before-install", { expiresAt: nowSeconds() + 600, controller }, (a) => a.enrollmentStillArmed === true);
  const first = await waitingFor(directory, "before-install-1");
  const printed = (await runAnswer([directory])).output;
  const { secondsLeft, ...shown } = JSON.parse(printed).pending;
  assert.deepEqual(shown, { step: "before-install", request: first.request, checkpoint: first.checkpoint, expiresAt: first.expiresAt });
  assert(secondsLeft > 500 && secondsLeft <= 600, "the time left is counted when the question is shown");
  assert(!printed.includes(controller), "an address is shown only where it has to be compared");
  const at = (checkpoint: string) => [directory, first.request, checkpoint];
  assert.deepEqual(await runAnswer(at("0x" + "0".repeat(64)), "{}"), REFUSED);
  assert.deepEqual(await runAnswer(at(first.checkpoint), "private text"), REFUSED);
  assert.deepEqual(await runAnswer([...at(first.checkpoint), "--code"], CODE), REFUSED);
  assert.deepEqual(await runAnswer(at(first.checkpoint), "{}"), ANSWERED);

  const second = await waitingFor(directory, "before-install-2");
  assert.equal(second.refused, "answer_refused");
  const good = JSON.stringify({ enrollmentStillArmed: true });
  assert.deepEqual(await runAnswer([directory, second.request, second.checkpoint], good), ANSWERED);
  assert.deepEqual(await runAnswer([directory, second.request, second.checkpoint], good),
    { code: 2, output: '{"error":"already_answered"}\n' });
  assert.deepEqual(await answered, { enrollmentStillArmed: true });
  assert.equal(await pendingQuestion(directory), null);
});

test("the answer command prints both signer addresses while they have to be compared", async (t) => {
  const directory = await temporaryDirectory(t);
  const { ask } = operatorQuestions({ directory, signal: new AbortController().signal, pollIntervalMs: 1, emit() {} });
  const signers = { controller: "0x" + "4".repeat(40), publisher: "0x" + "5".repeat(40) };
  const answered = ask("prepared", { enrollmentId: "fixture", ...signers }, (a) => a.signersCompared === true);
  const { request, checkpoint } = await waitingFor(directory, "prepared-1");
  const { code, output } = await runAnswer([directory]);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(output).pending, { step: "prepared", request, checkpoint, ...signers });
  assert.deepEqual(await runAnswer([directory, request, checkpoint], JSON.stringify({ signersCompared: true })), ANSWERED);
  await answered;
});

test("the answer command passes a pairing code in memory, also into a long directory path", async (t) => {
  const directory = join(await temporaryDirectory(t), "long-".repeat(30));
  await mkdir(directory, { mode: 0o700 });
  const asking = new AbortController();
  let question!: { request: string; checkpoint: string };
  let received: unknown;
  await new Promise<void>((done) => {
    void operatorQuestions({ directory, signal: asking.signal, pollIntervalMs: 1,
      emit(event) { if (event.event === "hold" && event.step === "pair-again") { question = event; done(); } } })
      .askForCode({}, () => false).then((given) => { received = given; });
  });
  const at = (checkpoint: string) => [directory, question.request, checkpoint, "--code"];
  assert.deepEqual(await runAnswer(at(question.checkpoint), "too-short"), REFUSED);
  assert.deepEqual(await runAnswer(at("0x" + "0".repeat(64)), CODE), REFUSED);
  assert.equal(received, undefined);
  assert.deepEqual(await runAnswer(at(question.checkpoint), CODE + "\n"), ANSWERED);
  while (received === undefined) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(received, { code: CODE });
  assert.equal(await pendingQuestion(directory), null);
  for (const file of await readdir(directory)) assert(!(await readFile(join(directory, file), "utf8")).includes(CODE), file);
  // The question is closed, so the same code cannot be delivered again.
  assert.deepEqual(await runAnswer(at(question.checkpoint), CODE), REFUSED);
});
