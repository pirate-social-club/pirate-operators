import { z } from "zod";
import { readBoundedStream } from "../../packages/community/ipfs.ts";
import { requireJob, TriviaFault } from "../../services/song-trivia-machine.ts";
import { openTriviaHost, type Command, type TriviaInstallation } from "./trivia-host.ts";

export interface PrivateInstallation extends TriviaInstallation {
  origin: string;
  /** Verify the community session and, on writes, the current CSRF token. */
  authenticate(request: Request, write: boolean): string | undefined;
}

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const requestId = z.string().regex(/^[a-f0-9]{32}$/);
const url = z.string().min(1).max(1024).optional();
const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("prepare"), revision, url }),
  z.strictObject({ op: z.literal("admit"), revision, request: requestId, url }),
  z.strictObject({ op: z.literal("receipt"), revision, request: requestId }),
  z.strictObject({ op: z.literal("abandon"), revision, request: requestId }),
  z.strictObject({ op: z.literal("release"), revision, hold: revision }),
]);

async function parse(request: Request): Promise<Command> {
  if (request.method === "GET") return { op: "inspect" };
  requireJob(request.method === "POST" && request.body &&
    request.headers.get("content-type")?.split(";")[0].trim() === "application/json", "invalid");
  try {
    const bytes = await readBoundedStream(request.body, 4096);
    return command.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch { throw new TriviaFault("invalid"); }
}

const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

// Only the private fixture dispatcher supplies an installation. No listener,
// background work, browser-selected enablement or public application binding.
export async function openPrivateTrivia(installation?: PrivateInstallation) {
  if (!installation) return;
  const input = installation;
  const { origin } = input;
  requireJob(new URL(origin).origin === origin && origin.startsWith("https://"), "invalid");
  const host = await openTriviaHost(input);
  async function handle(request: Request) {
    try {
      const target = new URL(request.url);
      const match = /^\/private\/trivia\/([A-Za-z0-9_-]{1,160})$/.exec(target.pathname);
      if (!match || target.search || target.hash) return reply({}, 404);
      const write = request.method !== "GET";
      const from = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
      requireJob(target.origin === origin && (site === null || site === "same-origin") &&
        (from === origin || (!write && from === null)), "denied");
      const principal = input.authenticate(request, write);
      requireJob(principal && principal === input.owner(), "denied");
      const action = await parse(request);
      const session = () => input.authenticate(request, write) === principal ? principal : undefined;
      const result = await host.command(match[1], session, action);
      return reply(result);
    } catch (error) {
      const code = error instanceof TriviaFault ? error.code : "storage";
      if (code === "denied") return reply({}, 403);
      if (code === "invalid") return reply({}, 400);
      if (code === "busy") return reply({ state: "held" }, 409);
      return reply({ state: "unconfirmed" }, 503);
    }
  }
  return { handle, close: host.close, settings: host.settings, wake: host.wake };
}
