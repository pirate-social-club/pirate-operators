// Operator entry with live Karaoke audio: services/runtime.ts unchanged, with
// its state Durable Object extended to accept audio frames. The coordinator can
// instead fold KaraokeAudioState's dispatch into runtime.ts; see
// docs/archive/handoffs/karaoke-capture-handoff.md.
import runtime, { type Env } from "./runtime.ts";
import { authorityPath, quicknetOperatorAuthority } from "./quicknet-offchain-authority.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "POST" && request.url === "http://service" + authorityPath) {
      return quicknetOperatorAuthority(env);
    }
    return runtime.fetch(request, env);
  },
};
export { KaraokeAudioState as ServiceState } from "./karaoke-audio.ts";
export { SpeechBudget } from "./speech-budget.ts";
