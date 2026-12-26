import { DurableObject } from "cloudflare:workers";
import { CommunityError, hashJson } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { canonicalPath } from "../../packages/recognition/canonical-protocol.ts";
import { recognitionMailbox } from "./recognition-mailbox.ts";

interface Env {
  SITES: string;
  MAIL: DurableObjectNamespace<Mailbox>;
}

// Control: expose the previous in-memory mailbox to independent requests.
// Each answer here can carry only a single complete response.
export class Mailbox extends DurableObject<Env> {
  private channel = Symbol();
  private box = recognitionMailbox(
    (JSON.parse(this.env.SITES) as CommunityConfig[]).find(c => c.communityId === this.ctx.id.name)!,
    this.channel,
  );
  private held = new Map<string, NonNullable<ReturnType<typeof this.box.collect>>>();

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === canonicalPath) {
      try {
        return await this.box.transport(new Request(request, {
          signal: AbortSignal.timeout(Number(request.headers.get("x-wait-ms") ?? 10_000)),
        }));
      } catch (error) {
        return new Response(null, { status: error instanceof CommunityError ? error.status : 504 });
      }
    }
    if (path === "/collect") {
      const q = this.box.collect(this.channel);
      if (!q) return new Response(null, { status: 204 });
      const wire = await q.request.json();
      this.held.set(hashJson(wire), q);
      return Response.json({ wire, generation: 1 });
    }
    const [, verb, id, , , last] = path.split("/");
    const q = this.held.get(id);
    if (q && verb === "answer" && last === "1" && q.answer(this.channel,
      new Response(await request.arrayBuffer(), { headers: request.headers }))) {
      this.held.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 409 });
  }
}

// Synthetic origins stand in for already admitted site channels.
export default {
  fetch(request: Request, env: Env) {
    const { origin } = new URL(request.url);
    const site = (JSON.parse(env.SITES) as CommunityConfig[]).find(c => c.app.origin === origin);
    if (!site || request.method !== "POST") return new Response(null, { status: 403 });
    return env.MAIL.getByName(site.communityId).fetch(request);
  },
};
