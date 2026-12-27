export type Phase = "queued" | "reading" | "dispatched" | "done" | "failed" | "uncertain" | "stale";
export type JobEvent = "claim" | "reserve" | "call" | "added" | "unchanged" | "fail" | "recover" | "withdraw" | "supersede";
export type Fault = "transition" | "fenced" | "denied" | "invalid" | "busy" | "budget" | "provider" | "storage" | "corrupt";

export class TriviaFault extends Error {
  readonly code: Fault;
  constructor(code: Fault) {
    super("trivia_" + code);
    this.code = code;
  }
}

export function requireJob(ok: unknown, code: Fault): asserts ok {
  if (!ok) throw new TriviaFault(code);
}

// The phase read under the writer lock determines the outcome, even if an
// exception arose before the caller received a successful commit reply.
export function transition(phase: Phase, event: JobEvent): Phase {
  const reading = phase === "reading", sent = phase === "dispatched";
  switch (event) {
    case "claim": if (phase === "queued") return "reading"; break;
    case "reserve": if (reading) return "dispatched"; break;
    case "call": if (sent) return phase; break;
    case "added": if (sent) return "done"; break;
    case "unchanged": if (reading || sent) return "done"; break;
    case "fail": if (reading || sent) return sent ? "uncertain" : "failed"; break;
    case "recover": if (reading || sent) return sent ? "uncertain" : "queued"; break;
    case "withdraw":
    case "supersede":
      if (phase === "queued" || reading || sent) return sent ? "uncertain" : "stale";
      break;
    default: event satisfies never;
  }
  throw new TriviaFault("transition");
}
