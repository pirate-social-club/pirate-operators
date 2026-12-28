// A reservation fixture whose identification answers can be scripted and whose
// service and community clocks can be moved together. Handlers, D1, community
// authorization and queue entrypoints are the actual ones; only the provider
// network and the clock are explicit simulations.
import assert from "node:assert/strict";
import type { RecognitionGateAlert } from "../packages/recognition/gate-watch.ts";
import type { RecognitionFailureEvent } from "../packages/recognition/failure-diagnostics.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { reservationId } from "../packages/recognition/intent.ts";
import { reservationClient } from "../packages/recognition/reservation-client.ts";
import { otherOwner, reservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

export const minutes = (n: number) => n * 60_000;
type Answer = Response | Error | ((request: Request) => Response | Promise<Response>);

export async function stallFixture(options: { second?: boolean; serviceDatabase?: (db: D1Database) => D1Database; providerTimer?: ProviderDeadlineTimer; windowSeconds?: number; dailySongs?: () => number | undefined } = {}) {
  const clock = { offset: 0 }, now = () => Date.now() + clock.offset;
  const failures: RecognitionFailureEvent[] = [], alerts: RecognitionGateAlert[] = [], identify: Answer[] = [], upload: Answer[] = [], lookup: Answer[] = [];
  const sent = { identifies: 0, uploads: 0, deletes: 0 };
  const removal: { fails: boolean; status: number; answer?(id: string): Response | undefined } = { fails: false, status: 503 };
  // Distinct songs have distinct fingerprints: the catalog matches only the
  // verification that follows an upload, never another song's original.
  let verify: string | undefined;
  const answer = async (value: Answer, request: Request) => {
    if (value instanceof Error) throw value;
    return typeof value === "function" ? value(request) : value;
  };
  const f = await reservationFixture({
    ...(options.second ? { secondCommunity: true, secondCreator: otherOwner } : {}),
    serviceDatabase: options.serviceDatabase, serviceNow: now, clientNow: now, providerTimer: options.providerTimer, windowSeconds: options.windowSeconds, dailySongs: options.dailySongs,
    diagnostics: event => { failures.push(event); }, gateAlerts: alert => { alerts.push(alert); }, timingDiagnostics() {}, reservationTimingDiagnostics() {},
    wrapProvider: inner => ({
      async request(request) {
        if (new URL(request.url).pathname === "/v1/identify") {
          sent.identifies++;
          const scripted = identify.shift();
          if (scripted) return answer(scripted, request);
          const id = verify;
          verify = undefined;
          return Response.json(id ? { status: { code: 0 }, metadata: { custom_files: [{ acrid: id }] } } : { status: { code: 1001 } });
        }
        if (request.method === "GET" && lookup.length) return answer(lookup.shift()!, request);
        if (request.method === "DELETE") {
          sent.deletes++;
          const reply = removal.answer?.(new URL(request.url).pathname.split("/").at(-1)!);
          if (reply) return reply;
          if (removal.fails) return new Response(null, { status: removal.status });
        }
        if (request.method !== "POST") return inner.request(request);
        sent.uploads++;
        const scripted = upload.shift();
        if (scripted) return answer(scripted, request);
        const response = await inner.request(request);
        verify = (await response.clone().json() as { data: { acr_id: string } }).data.acr_id;
        return response;
      },
    }),
  });
  const read = async (table: string) => rows(f.db, `shared_recognition_${table}`);
  return {
    f, clock, now, failures, alerts, identify, upload, lookup, sent, removal, read,
    /** The catalog file the next unscripted identification hears. */
    hear(matchId: string) { verify = matchId; },
    /** The service's signed status, requested the way a community polls it. */
    async status(song: Pick<Awaited<ReturnType<typeof submit>>, "app" | "intent">) {
      const { publisher, transport } = song.app.f.ports.catalog!;
      return reservationClient({ profile: f.profile, publisher, transport, now, current: async () => {}, beforeSend: async () => {} }).status(song.intent);
    },
    /** One song up to its first enrollment run, before the service looks at the
     * song again. A failed recording is still as that run left it. */
    async enrolled() {
      const song = await this.song();
      await f.runShared(song.id);
      await f.runRecording(String((await read("recordings"))[0]!.recording_id));
      return song;
    },
    async gate() { return (await read("original_gate"))[0]?.reservation_id ?? null; },
    async reservation(id: string) { return (await read("reservations")).find(r => r.reservation_id === id)!; },
    async call(id: string) { return (await read("original_calls")).find(r => r.reservation_id === id); },
    /** Everything the recognition service has saved, for exact comparisons. */
    async saved() {
      return Object.fromEntries(await Promise.all(["reservations", "original_calls", "original_gate", "recordings", "events",
        "publications", "quota_charges", "catalog_revision"].map(async table => [table, await read(table)] as const)));
    },
    /** Submits one song and hands it to the recognition service. */
    async song(index = 0, encoding = "master") {
      const song = await submit(f, index, encoding);
      await song.app.deliver(song.jobId);
      return { ...song, id: reservationId(song.intent) };
    },
    /** A song at the gate whose saved answer is this one, as version 977a988d
     * leaves it. A real run makes every row and charge, also the community's own;
     * only the answer is replaced. */
    async stored(answer: unknown, status = 200, index = 0) {
      const song = await this.song(index), body = JSON.stringify(answer);
      identify.push(unknownMatch());
      await f.runShared(song.id);
      const call = await this.call(song.id);
      assert.deepEqual([call?.state, await this.gate()], ["received", song.id]);
      await f.db.prepare("UPDATE shared_recognition_original_calls SET receipt_json=? WHERE reservation_id=?")
        .bind(canonical({ ...JSON.parse(String(call!.receipt_json)), status, body, bodySha256: hashText(body) }), song.id).run();
      return song;
    },
  };
}
/** The answer that still keeps a song at the gate: it matches a file the service
 * does not know. Every status or code that decides nothing is asked again. */
export const unknownMatch = () => Response.json({ status: { code: 0, msg: "private provider text" }, metadata: { custom_files: [{ acrid: "missing" }] } });
export type StallFixture = Awaited<ReturnType<typeof stallFixture>>;
export const html = (status: number) => new Response("<html>upstream error</html>", { status, headers: { "content-type": "text/html" } });
export function assertHeld(actual: unknown, id: string) { assert.equal(actual, id, "the song keeps the shared gate"); }
