import { insist, object } from "./common.ts";
import { readBounded, type IpfsTransport } from "./ipfs.ts";
import { pinEntries } from "./pin-list.ts";

// Only the community's own server uses this. The hosted Workers contain ipfs.ts
// and pin-list.ts, and even unused text there changes their reviewed bundles.

/** Whether Filebase says that it does not have this very file. This is its whole
 * answer to pin/ls for one, read from the service on 2026-12-24. Everything else,
 * also a list without the file, leaves open whether it is there. */
export function pinMissing(status: number, answer: unknown, root: string) {
  if (status !== 400 || typeof answer !== "object" || answer === null) return false;
  const { Message, Code, Type } = answer as Record<string, unknown>;
  return Object.keys(answer).length === 3 && Type === "error" && Code === 1 &&
    Message === `path '${root}' is not pinned`;
}

/** Whether the bucket of this token holds a file, whole and finished. Like
 * reconcilePin, only a recursive pin says so, and only in a whole answer that
 * names the file once. Any other answer leaves it open. */
export async function holdsPin(
  root: string,
  token: string,
  send: IpfsTransport,
): Promise<"held" | "missing" | "unavailable"> {
  try {
    const response = await send(new Request(`https://rpc.filebase.io/api/v0/pin/ls?arg=${root}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(60000),
    }));
    if (response.status !== 200) {
      const raw = await readBounded(response, 65536, false);
      const answer: unknown = JSON.parse(new TextDecoder().decode(raw));
      return pinMissing(response.status, answer, root) ? "missing" : "unavailable";
    }
    insist(response.body, "ipfs_unavailable", 503);
    const types: unknown[] = [];
    for await (const [found, pin] of pinEntries(response.body, true))
      if (found === root) types.push(object(pin).Type);
    return types.length === 1 && types[0] === "recursive" ? "held" : "unavailable";
  } catch {
    return "unavailable";
  }
}
