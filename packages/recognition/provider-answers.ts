// The one table that says what an answer of the recognition provider means for
// the song that is at the gate, and how long a song may wait for each kind.
//
// service: the service itself fails, so no song can be checked now and nobody's
//   ends. It waits, the operator is told by the gate alert, and the request is
//   made again after growing pauses. This is counted nowhere.
// song: the provider answers properly, but this one file is not right. Such
//   looks are counted. After twelve of them and an hour the song ends, and the
//   next one goes on.
// clear: an answer that decides at once.
import { object } from "../community/common.ts";
import { providerJson, type ProviderResponse } from "../moderation/provider-http.ts";

export type AnswerCause = "service" | "song" | "clear";
interface Row {
  request: "lookup" | "upload" | "check" | "any";
  statuses?: readonly number[];
  /** Codes in the body of a successful answer. */
  codes?: readonly number[];
  cause: AnswerCause;
  /** Whether the provider may have kept a file. */
  stored: boolean;
}
export const PROVIDER_ANSWERS: readonly Row[] = [
  { request: "any", statuses: [401, 402, 403, 404, 405, 429], cause: "service", stored: false },
  // The first lookup of a song: a match, no match, or no fingerprint.
  { request: "lookup", codes: [0, 1001, 2004], cause: "clear", stored: false },
  { request: "upload", statuses: [400, 411, 413, 415, 422], cause: "clear", stored: false },
  // A conflict is about this file, and it may be there already.
  { request: "upload", statuses: [409], cause: "song", stored: true },
  // Unless it names nothing that counts: then it is the same as 1001.
  { request: "check", codes: [0], cause: "clear", stored: true },
  // No match, or no fingerprint: this file is not heard yet.
  { request: "check", codes: [1001, 2004], cause: "song", stored: true },
];
/** Everything else: 408, 5xx, code 3003, a body that cannot be read, any other
 * status or code, and no answer at all. */
const UNKNOWN = { cause: "service", stored: true } as const;

/** What a listing, or the song's own community, can show against one file.
 * All of these have the cause "song". */
export type FileFault = "not_listed" | "not_finished" | "not_heard" | "community";
export const FAULT_LOOKS = 12;
export const FAULT_ENDS_AFTER_MS = 60 * 60_000;
/** The service looks each minute. After a longer gap, such as an outage, nobody
 * knows what the provider did meanwhile, and the hour starts again. */
export const LOOKS_UNBROKEN_MS = 10 * 60_000;

/** The longest pause, and the only one before an upload that may have been
 * stored is sent again. */
export const LONGEST_PAUSE_MS = 10 * 60_000;
/** The pause after the nth failure of the service in a row. The shortest one is
 * the claim lease of 120 s and the request's own 30 s, so the earlier request
 * is over by then. */
export const servicePause = (failures: number) =>
  Math.min(LONGEST_PAUSE_MS, Math.max(150_000, 2 * 60_000 * 2 ** Math.min(10, Math.max(0, failures - 1))));

export function providerAnswer(request: "lookup" | "upload" | "check", receipt: ProviderResponse): { cause: AnswerCause; stored: boolean } {
  const rows = PROVIDER_ANSWERS.filter((row) => row.request === request || row.request === "any"),
    known = rows.find((row) => row.statuses?.includes(receipt.status));
  if (known) return known;
  let code: unknown;
  try {
    const body = providerJson(receipt);
    // An accepted upload. The file in it is judged by its own state.
    if (request === "upload") return { cause: "clear", stored: true };
    code = object(body.status).code;
  } catch {
    return UNKNOWN;
  }
  return rows.find((row) => row.codes?.includes(code as number)) ?? UNKNOWN;
}

/** unknown: a file may be there. refused: none is, and the service is at fault.
 * rejected: this file was not taken. */
export function uploadOutcome(receipt: ProviderResponse): "accepted" | "unknown" | "refused" | "rejected" {
  const { cause, stored } = providerAnswer("upload", receipt);
  if (cause === "service") return stored ? "unknown" : "refused";
  return cause === "clear" && stored ? "accepted" : "rejected";
}

const obstacles = new WeakSet<object>();
/** Marks a failure as one of the song's own community: its permission, its
 * server or its files. The error itself stays as it is. */
export async function ofCommunity<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw markCommunity(error);
  }
}
export function markCommunity(error: unknown) {
  if (typeof error === "object" && error !== null) obstacles.add(error);
  return error;
}
export const isOfCommunity = (error: unknown) => typeof error === "object" && error !== null && obstacles.has(error);
