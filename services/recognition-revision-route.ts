import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  recognitionMailboxTransport, type CollectorSelection, type CollectorSend,
} from "../packages/recognition/collector-channel.ts";
import { collectorSelector, type CollectorRevisions } from "../packages/recognition/collector-selection.ts";
import { collectorFetch } from "./shared-recognition-collector.ts";

const hint = "x-pirate-collector-selection";
type Inputs = Parameters<typeof collectorSelector>[0] & { selected: true; collector: CollectorRevisions };
type Signer = Parameters<typeof recognitionMailboxTransport>[1];

/** Wrap the sender for one selection, including both challenge and proof requests. */
export function collectorRevisionSend(selection: CollectorSelection, send: CollectorSend): CollectorSend {
  const key = hashJson(selection);
  return request => {
    request.headers.set(hint, key);
    return send(request);
  };
}

/** One selected installation. The selector authenticates both slots at construction.
 * The hint only chooses which proof and mailbox collectorFetch must check. */
export function recognitionRevisionRoute(input: Inputs) {
  insist(input.selected === true, "collector_selection_required", 409);
  const collector = structuredClone(input.collector);
  const collectorFor = collectorSelector({ ...input, collector });
  const slots = new Map<string, ReadonlyMap<string, CollectorSelection>>();
  for (const record of [collector.original, collector.practice]) {
    if (!record) continue;
    const selection = record.body;
    slots.set(hashJson(selection), new Map([[selection.communityId, selection]]));
  }

  return {
    async fetch(request: Request, namespace: Parameters<typeof collectorFetch>[1],
      current: (id: string) => Promise<CommunityConfig>) {
      const selected = slots.get(request.headers.get(hint) ?? "");
      if (!selected) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
      return collectorFetch(request, namespace, selected, current);
    },
    // Bind each managed question and its cancellation to the same reviewed slot.
    transport(config: CommunityConfig, signer: Signer, send: CollectorSend) {
      const selection = collectorFor(config)!.body;
      return recognitionMailboxTransport(selection, signer, collectorRevisionSend(selection, send));
    },
  };
}
