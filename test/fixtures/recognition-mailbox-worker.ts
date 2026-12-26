import disabled, { recognitionWorker } from "../../services/shared-recognition-worker.ts";
import type { SharedRecognitionEnv } from "../../services/shared-recognition-configuration.ts";
import type { CollectorRecords } from "../../services/shared-recognition-collector.ts";
import { Mailbox } from "../../services/recognition-mailbox.ts";
import { CommunityError, hashJson } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { readCanonicalBytes } from "../../packages/recognition/canonical-protocol.ts";
export { Mailbox };

interface Env extends SharedRecognitionEnv {
  SITES: string;
  CONTROL: string;
  CURRENT: Fetcher;
  RECOGNITION_MAILBOX: DurableObjectNamespace<Mailbox>;
}
const receiptHeader = "x-pirate-canonical-receipt";
const empty = (status: number) => new Response(null, { status });

export default {
  async fetch(request: Request, env: Env) {
    const sites = JSON.parse(env.SITES) as CollectorRecords;
    const [, , , communityId, verb, id, generation, offset, last] = new URL(request.url).pathname.split("/");
    const current = sites.find(s => s.body.communityId === communityId);
    // The registry lives with the synthetic recognition runtime and its D1
    // installation. Only the isolated test bridges that read across processes.
    const worker = !sites.length ? disabled : recognitionWorker(sites, () => ({
      async collectorConfiguration(id: string) {
        const response = await env.CURRENT.fetch("https://registry.invalid/" + id);
        if (!response.ok) throw Error("registry unavailable");
        return await response.json() as CommunityConfig;
      },
      async fetch() { throw Error("unexpected dispatch"); },
      async queue() { throw Error("unexpected queue"); },
      async scheduled() { throw Error("unexpected cron"); },
    }));
    if (verb !== "progress" && verb !== "frame")
      return worker.fetch(request as Parameters<typeof worker.fetch>[0], env);

    // Only the old frame-by-frame control and instrumentation stay local.
    if (!current || request.headers.get("x-control") !== env.CONTROL) return empty(403);
    const box = env.RECOGNITION_MAILBOX.getByName(hashJson(current.body));
    try {
      if (verb === "progress") return Response.json(await box.progress(id));
      if (!["0", "1"].includes(last)) return empty(400);
      const status = Number(request.headers.get("x-answer-status"));
      const mime = request.headers.get("content-type") ?? "";
      const receipt = request.headers.get(receiptHeader) ?? "";
      if (!Number.isInteger(status) || status < 200 || status > 599 || [204, 205, 304].includes(status)) return empty(400);
      if (status < 300 && JSON.parse(receipt || "null")?.payload?.requestSha256 !== id) return empty(409);
      const bytes = await readCanonicalBytes(request, 65_536, AbortSignal.timeout(10_000));
      if (!bytes.length) return empty(400);
      return empty(await box.offer(id, Number(generation), Number(offset), {
        status, mime, receipt, bytes, last: last === "1",
      }));
    } catch (error) {
      if (error instanceof CommunityError) return empty(error.code === "canonical_response_too_large" ? 413 : error.status);
      if (error instanceof SyntaxError) return empty(400);
      throw error;
    }
  },
};
