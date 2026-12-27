import type { Action } from "./song-discussion-client.ts";

export interface PendingComment {
  storedId: string | null;
  reserve(requestId: string): boolean;
  clear(requestId: string): boolean;
}

const settled = "settled";
const uncleared = new Set<string>();

// Retry a transient cleanup read once. Only a confirmed match permits a mutation.
function readForCleanup(key: string) {
  try { return sessionStorage.getItem(key); }
  catch { return sessionStorage.getItem(key); }
}

function clear(key: string, requestId: string): boolean {
  try {
    if (readForCleanup(key) !== requestId) return false;
    try { sessionStorage.removeItem(key); } catch { /* Check for a retained ID below. */ }
    const remaining = readForCleanup(key);
    if (remaining === null) return true;
    if (remaining !== requestId) return false;
    // A failed removal must not leave an acknowledgement looking like a lost response.
    sessionStorage.setItem(key, settled);
    if (readForCleanup(key) === settled) return false;
  } catch { /* Storage may have become read-only during the send. */ }

  // Keep only the random ID across route changes and a reload of this history entry.
  uncleared.add(requestId);
  try {
    const pirateSettledComments = { ...history.state?.pirateSettledComments, [requestId]: true };
    history.replaceState({ ...history.state, pirateSettledComments }, "");
  } catch { /* The in-memory guard still applies in this document. */ }
  return false;
}

// Look up only an explicit submission. Never store a draft, session or verification result.
export async function pendingCommentSlot(
  communityId: string, postId: string, authorId: string, action: Extract<Action, { kind: "comment" }>,
): Promise<PendingComment | undefined> {
  try {
    const intent = JSON.stringify([communityId, postId, authorId, action.parentId, action.body]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(intent));
    const key = "pirate.comment.v1." + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
    const original = sessionStorage.getItem(key);
    const storedId = original === settled || (original !== null &&
      (uncleared.has(original) || globalThis.history?.state?.pirateSettledComments?.[original] === true))
      ? null : original;
    if (storedId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(storedId))
      return;
    return {
      storedId,
      reserve(requestId) {
        try {
          // Verification can take time. Never replace a different pending send.
          if (sessionStorage.getItem(key) !== original) return false;
          if (storedId === null) sessionStorage.setItem(key, requestId);
          return sessionStorage.getItem(key) === requestId;
        } catch { return false; }
      },
      clear: requestId => clear(key, requestId),
    };
  } catch { return; }
}
