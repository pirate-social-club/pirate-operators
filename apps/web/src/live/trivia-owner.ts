import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { httpProviders } from "../shell/management/provider-http.ts";
import type { SongTriviaPort, TriviaAnswer } from "../shell/trivia-action.tsx";
import { memberFetch } from "./member-service.ts";

const TIMEOUT_MS = 30_000;

/** Song trivia for the community's owner. Off until the server says otherwise:
 * a site without it answers 404 once, and is not asked again in this session. */
export function createOwnerTrivia(input: {
  /** The owner's CSRF token, or undefined for everybody else. */
  owner: () => string | undefined;
  /** The page on show, or undefined where trivia has no part. */
  page: () => string | undefined;
}) {
  const [answer, setAnswer] = createSignal<{ csrf: string; state: "on" | "off"; ready: boolean } | undefined>(undefined, { ownedWrite: true });
  const current = createMemo(() => {
    const known = answer();
    return known && known.csrf === input.owner() ? known : undefined;
  });
  let read = 0;
  onCleanup(() => { read++; });

  async function refresh() {
    const csrf = input.owner();
    if (!csrf) return;
    const mine = ++read;
    const settle = (state: "on" | "off", ready = false) => {
      if (mine === read && input.owner() === csrf) setAnswer({ csrf, state, ready });
    };
    try {
      const response = await memberFetch("/api/trivia", {
        credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) settle("on", (await response.json() as { ready?: unknown } | null)?.ready === true);
      else if (response.status < 500) settle("off");
    } catch { /* What is known stays. The next page asks again. */ }
  }
  createEffect(
    () => ({ csrf: input.owner(), page: input.page() }),
    ({ csrf, page }) => {
      const known = answer();
      if (csrf && page && !(known?.csrf === csrf && known.state === "off")) void refresh();
    },
  );

  async function send(path: string, body?: object) {
    const csrf = input.owner();
    if (!csrf) throw Error("Owner access required");
    const response = await memberFetch("/api/trivia/" + path, {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body
        ? { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) }
        : { headers: { accept: "application/json" } }),
    });
    const value = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (response.status === 401 || response.status === 403 || value?.error === "trivia_not_ready") void refresh();
    return { ...value, status: response.status } as Record<string, unknown> & { status: number };
  }

  const song: SongTriviaPort = {
    read: async (postId, request) =>
      await send(`songs/${postId}${request ? `?request=${request}` : ""}`) as unknown as TriviaAnswer,
    generate: async (postId, body) =>
      await send(`songs/${postId}`, { op: "generate", ...body }) as unknown as TriviaAnswer,
  };
  const providers = httpProviders(async (kind, body) => {
    const { status, ...value } = await send("connections/" + kind, body);
    if (status !== 200) throw Object.assign(Error("Connection refused"), { code: value.error });
    return value;
  });
  const on = () => current()?.state === "on";
  const ready = () => on() && current()!.ready;
  return {
    /** Undefined while the server has not answered yet. */
    state: () => current()?.state,
    ready, refresh,
    providers: () => on() ? providers : undefined,
    song: () => ready() ? song : undefined,
    /** The link typed on the form, for a song the server has accepted. */
    async keep(submission: string, url: string) {
      if ((await send("links", { submission, url })).status !== 200) throw Error("Link not kept");
    },
  };
}
