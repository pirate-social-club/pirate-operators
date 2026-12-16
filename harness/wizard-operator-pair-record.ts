// Private records of one attended run, in its own 0700 handoff directory. They
// hold questions, answers and which setup writes were sent. They never hold a
// key, a pairing code, a cookie or any browser state.
import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createJSON, privateDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { receiveCode } from "./wizard-operator-pair-code.ts";

type Row = Record<string, any>;

export const MAX_RECORD_BYTES = 262_144;
const SETUP = "pirate.wizard-operator-pair-setup/1";
const QUESTION = "pirate.wizard-operator-pair-question/2";

/** Digest of the value as it will be read back from disk. */
export const digest = (value: unknown): string => hashJson(JSON.parse(JSON.stringify(value)));

// Resume ------------------------------------------------------------------

export interface SetupRecord {
  /** The host without its session token, which changes with each pairing. */
  host: string;
  /** The name, domain and signing origin of this setup. */
  request: string;
  /** The furthest stage this tool has sent a write for. */
  reached: number;
}

const LAST_STAGE = 5;

export async function recordSetup(directory: string, setup: SetupRecord) {
  await createJSON(directory, "setup", { schema: SETUP, ...setup });
}

/** Written before the request leaves, so a lost reply still leaves a trace. */
export async function recordWrite(directory: string, stage: number) {
  await createJSON(directory, "sent-" + stage, { stage });
}

/** Reads what a stopped run was allowed to have saved. */
export async function readStoppedRun(directory: string): Promise<SetupRecord> {
  await privateDirectory(directory);
  const saved = await readPrivateJSON<Row>(join(directory, "setup.json"), MAX_RECORD_BYTES);
  if (saved.schema !== SETUP || typeof saved.host !== "string" || typeof saved.request !== "string" ||
      !Number.isInteger(saved.reached) || saved.reached < 0 || saved.reached > LAST_STAGE)
    throw Error("stopped_run_invalid");
  let reached = saved.reached as number;
  for (let stage = 1; stage <= LAST_STAGE; stage++) {
    const sent = await lstat(join(directory, `sent-${stage}.json`)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    });
    if (sent?.isFile()) reached = Math.max(reached, stage);
  }
  return { host: saved.host, request: saved.request, reached };
}

// Questions ---------------------------------------------------------------

export type QuestionStep =
  | "preflight"
  | "connected"
  | "prepared"
  | "before-install"
  | "before-delivery"
  | "pair-again"
  | "before-publishing"
  | "before-publishing-approval"
  | "before-activation"
  | "setup-finished"
  | "signed-in"
  | "confirm-start"
  | "confirm-top-up"
  | "after-drive"
  | "finish";

export type QuestionEvent =
  | { event: "hold"; step: QuestionStep; request: string; checkpoint: string }
  | { event: "recheck"; step: QuestionStep; reason: string };

export type Ask = (
  step: QuestionStep,
  facts: Row,
  valid: (answer: Row) => boolean,
  options?: { check?: () => void; signal?: AbortSignal },
) => Promise<Row>;

/** Asks for a second pairing code. An ordinary answer can be given instead. */
export type AskForCode = (facts: Row, valid: (answer: Row) => boolean) => Promise<{ code: string } | { answer: Row }>;

const UNREADABLE_POLLS = 20;

/**
 * Asks a person through files. Each question and answer is written once. An
 * answer that does not fit is refused and the question is asked again.
 */
export function operatorQuestions(options: {
  directory: string;
  emit: (event: QuestionEvent) => void;
  signal: AbortSignal;
  pollIntervalMs?: number;
}): { ask: Ask; askForCode: AskForCode } {
  const { directory, emit, pollIntervalMs = 250 } = options;
  const turns = new Map<QuestionStep, number>();
  let sequence = 0;

  async function record(step: QuestionStep, facts: Row) {
    const turn = (turns.get(step) ?? 0) + 1;
    turns.set(step, turn);
    const request = `${step}-${turn}`;
    const question = JSON.parse(JSON.stringify(
      { schema: QUESTION, sequence: ++sequence, step, requestId: randomUUID(), facts }));
    await createJSON(directory, request, question);
    return { step, request, checkpoint: hashJson(question) };
  }
  async function readAnswer(question: { request: string; checkpoint: string }, stopped: () => void): Promise<Row | null> {
    for (let unreadable = 0; unreadable < UNREADABLE_POLLS; ) {
      try {
        const reply = await readPrivateJSON<Row>(join(directory, question.request + "-ready.json"), MAX_RECORD_BYTES);
        return reply.checkpoint === question.checkpoint && reply.answer && typeof reply.answer === "object"
          ? reply.answer : null;
      } catch (error) {
        // A file that is still being written can be briefly unreadable.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable++;
      }
      await delay(pollIntervalMs);
      stopped();
    }
    return null;
  }
  const refused = (step: QuestionStep) => emit({ event: "recheck", step, reason: "answer_refused" });

  return {
    async ask(step, facts, valid, { check, signal } = {}) {
      const stopped = () => {
        options.signal.throwIfAborted();
        signal?.throwIfAborted();
        check?.();
      };
      for (let shown = facts; ; shown = { ...facts, refused: "answer_refused" }) {
        stopped();
        const question = await record(step, shown);
        emit({ event: "hold", ...question });
        const answer = await readAnswer(question, stopped);
        if (answer && valid(answer)) return answer;
        refused(step);
      }
    },

    async askForCode(facts, valid) {
      const stopped = () => options.signal.throwIfAborted();
      for (let shown = facts; ; shown = { ...facts, refused: "answer_refused" }) {
        stopped();
        const question = await record("pair-again", shown);
        const intake = await receiveCode(directory, question.request, question.checkpoint);
        try {
          emit({ event: "hold", ...question });
          const given = await Promise.race([
            intake.code.then((code) => ({ code })),
            readAnswer(question, stopped).then((answer) => ({ answer })),
          ]);
          if ("code" in given) {
            // Marks the question as answered, without the code.
            await createJSON(directory, question.request + "-ready",
              { checkpoint: question.checkpoint, answer: { codeReceived: true } });
            return given;
          }
          if (given.answer && valid(given.answer)) return { answer: given.answer };
        } finally {
          await intake.close();
        }
        refused("pair-again");
      }
    },
  };
}

export interface PendingQuestion {
  step: string;
  request: string;
  checkpoint: string;
  /** Why the previous answer or check was refused. */
  refused?: string;
  /** Both signers, only while a person has to compare them with the launch record. */
  controller?: string;
  publisher?: string;
  /** When the enrollment approval expires, in seconds, and what is left of it now. */
  expiresAt?: number;
  secondsLeft?: number;
}

/** The question that is waiting now, read from the records alone. */
export async function pendingQuestion(directory: string): Promise<PendingQuestion | null> {
  await privateDirectory(directory);
  const names = await readdir(directory);
  const answered = (request: string) => names.includes(request + "-ready.json");
  const read = (request: string) => readPrivateJSON<Row>(join(directory, request + ".json"), MAX_RECORD_BYTES);
  let latest: { request: string; question: Row } | null = null;
  for (const name of names) {
    if (!/^[a-z-]+-\d+\.json$/.test(name)) continue;
    const request = name.slice(0, -".json".length);
    const question = await read(request);
    if (question.schema === QUESTION && question.sequence > (latest?.question.sequence ?? 0)) latest = { request, question };
  }
  if (!latest) {
    // The stock DNS hold comes before every question of this tool.
    if (!names.includes("dns.json") || answered("dns")) return null;
    return { step: "dns", request: "dns", checkpoint: hashJson(await read("dns")) };
  }
  if (answered(latest.request)) return null;
  const { step, facts } = latest.question;
  return { step, request: latest.request, checkpoint: hashJson(latest.question),
    ...(typeof facts?.refused === "string" ? { refused: facts.refused } : {}),
    ...(step === "prepared" ? { controller: facts.controller, publisher: facts.publisher } : {}),
    ...(typeof facts?.expiresAt === "number"
      ? { expiresAt: facts.expiresAt, secondsLeft: facts.expiresAt - Math.ceil(Date.now() / 1000) } : {}) };
}
