import { insist, object } from "./common.ts";

/** DOM and Workers stream readers differ in whether a completed read
 * includes a value. Only consume the bytes of unfinished reads. */
export interface ByteStream {
  getReader(): {
    read(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
    cancel(): Promise<unknown>;
    releaseLock(): void;
  };
}
/** Whether Filebase says that it does not have this very file. This is its whole
 * answer to pin/ls for one, read from the service on 2026-12-24. Everything else,
 * also a list without the file, leaves open whether it is there. */
export const pinMissing = (status: number, answer: unknown, root: string) => {
  if (status !== 400 || typeof answer !== "object" || answer === null) return false;
  const { Message, Code, Type } = answer as Record<string, unknown>;
  return Object.keys(answer).length === 3 && Type === "error" && Code === 1 &&
    Message === `path '${root}' is not pinned`;
};
/** Far more than one root and its type. */
const MAX_ENTRY = 65536;

/** The roots of a pin/ls answer, `{"Keys":{"<root>":{"Type":"recursive"},…}}`,
 * one at a time. A question about one file may be answered with that file or
 * with the list of the whole bucket, which grows with every file ever stored.
 * So this keeps no more than one entry, and only the time limit of the request
 * ends a long answer. It throws if the answer is anything else or is cut off.
 * `only` also refuses other members beside Keys. */
export async function* pinEntries(
  stream: ByteStream,
  only = false,
): AsyncGenerator<[root: string, pin: unknown], void, undefined> {
  const reader = stream.getReader(),
    decoder = new TextDecoder("utf-8", { fatal: true });
  // `held` is the unfinished member: of the answer at depth 1, of Keys at depth 2.
  let held = "", depth = 0, quoted = false, escaped = false, listed = false, inKeys = false, ended = false;
  const member = () => {
    const rows = Object.entries(object(JSON.parse(`{${held}}`)));
    insist(rows.length === 1, "pin_list_invalid", 503);
    held = "";
    return rows[0]!;
  };
  try {
    while (true) {
      const part = await reader.read();
      const text = part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
      for (const c of text) {
        if (quoted) {
          held += c;
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === '"') quoted = false;
          insist(held.length <= MAX_ENTRY, "pin_list_invalid", 503);
          continue;
        }
        if (/\s/.test(c)) continue;
        insist(!ended, "pin_list_invalid", 503);
        if (depth === 0) {
          insist(c === "{", "pin_list_invalid", 503);
          depth = 1;
          continue;
        }
        const level = inKeys ? 2 : 1, closes = c === "}" || c === "]";
        if (depth === level && (c === "," || closes)) {
          insist(c !== "]", "pin_list_invalid", 503);
          // Nothing is held after `{` or after the end of Keys.
          if (held) {
            const [name, value] = member();
            if (inKeys) yield [name, value];
            else insist(!only && name !== "Keys", "pin_list_invalid", 503);
          }
          if (closes) {
            depth--;
            if (inKeys) inKeys = false;
            else ended = true;
          }
          continue;
        }
        if (!inKeys && depth === 1 && c === "{" && held === '"Keys":') {
          insist(!listed, "pin_list_invalid", 503);
          listed = inKeys = true;
          held = "";
          depth = 2;
          continue;
        }
        if (c === '"') quoted = true;
        else if (c === "{" || c === "[") depth++;
        else if (closes) depth--;
        held += c;
        insist(held.length <= MAX_ENTRY, "pin_list_invalid", 503);
      }
      if (part.done) break;
    }
    insist(ended && listed, "pin_list_invalid", 503);
  } finally {
    // Also when the reader of this list has seen enough. A stream may confirm
    // its cancellation late or never, so nothing waits for that.
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
