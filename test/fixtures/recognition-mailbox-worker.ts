import recognitionWorker from "../../services/shared-recognition-worker.ts";
import { collectorCapability, type CollectorCapability, type CollectorFrame as Frame } from "../../services/shared-recognition-collector.ts";
import { DurableObject } from "cloudflare:workers";
import { CommunityError, hashJson } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  readCanonicalBytes,
  type CanonicalWireRequest,
} from "../../packages/recognition/canonical-protocol.ts";

interface Env {
  SITES: string;
  ENABLED: string;
  LEASE_MS: string;
  MAIL: DurableObjectNamespace<Mailbox>;
}

const receiptHeader = "x-pirate-canonical-receipt";
const empty = (status: number) => new Response(null, { status });

// Only a pending pull lives in memory. A reconstructed object cannot resume
// the old HTTP response. Keep its wire hash until the signature expires.
export class Mailbox extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private readers = new Map<string, (frame: Frame | null) => void>();

  private uploads = new Map<string, {
    stop: () => void; demand?: () => void; pending: number; waits: number;
  }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, wire TEXT, audioBytes INTEGER, expiry INTEGER, deadline INTEGER,
      generation INTEGER DEFAULT 0, lease INTEGER DEFAULT 0, sent INTEGER DEFAULT 0
    )`);
    this.sql.exec("UPDATE questions SET wire = NULL WHERE wire IS NOT NULL");
  }

  private expire() {
    const now = Date.now();
    for (const { id } of this.sql.exec<{ id: string }>(
      "SELECT id FROM questions WHERE wire IS NOT NULL AND (deadline <= ? OR (sent > 0 AND lease <= ?))", now, now,
    ).toArray()) this.cancel(id);
    this.sql.exec("DELETE FROM questions WHERE expiry <= ?", now);
  }

  cancel(id: string) {
    this.sql.exec("UPDATE questions SET wire = NULL WHERE id = ? AND wire IS NOT NULL", id);
    this.readers.get(id)?.(null);
    this.uploads.get(id)?.stop();
  }

  open(body: string, limit: number, audioBytes: number) {
    const wire = JSON.parse(body) as CanonicalWireRequest;
    this.expire();
    const id = hashJson(wire);
    const expiry = wire.payload.expiresAt * 1000;
    const deadline = Math.min(expiry, Date.now() + limit);
    if (deadline <= Date.now()) return 504;
    if (this.sql.exec("SELECT id FROM questions WHERE id = ?", id).toArray().length) return 409;
    const { total, streams } = this.sql.exec<{ total: number; streams: number }>(
      "SELECT COUNT(*) AS total, COUNT(NULLIF(audioBytes, 0)) AS streams FROM questions WHERE wire IS NOT NULL",
    ).one();
    if (total >= 8 || (audioBytes && streams >= 2)) return 503;
    this.sql.exec("INSERT INTO questions(id, wire, audioBytes, expiry, deadline) VALUES(?,?,?,?,?)",
      id, body, audioBytes, expiry, deadline);
    return 200;
  }

  collect() {
    this.expire();
    const now = Date.now();
    for (const id of this.uploads.keys()) {
      if (this.sql.exec("SELECT id FROM questions WHERE id = ? AND lease <= ?", id, now).toArray().length)
        this.cancel(id);
    }
    const [claim] = this.sql.exec<{ wire: string; generation: number }>(
      `UPDATE questions SET generation = generation + 1, lease = MIN(deadline, ?)
       WHERE id = (SELECT id FROM questions WHERE wire IS NOT NULL AND sent = 0
         AND lease <= ? ORDER BY rowid LIMIT 1) RETURNING wire, generation`,
      now + Number(this.env.LEASE_MS), now,
    ).toArray();
    return claim ?? null;
  }

  claimed(id: string, generation: number) {
    const [row] = this.sql.exec<{ wire: string }>(
      `SELECT wire FROM questions WHERE id = ? AND wire IS NOT NULL AND generation = ?
       AND sent = 0 AND lease > ? AND deadline > ?`, id, generation, Date.now(), Date.now(),
    ).toArray();
    return row?.wire ?? null;
  }

  async take(id: string): Promise<Frame | null> {
    const [row] = this.sql.exec<{ deadline: number }>(
      "SELECT CASE WHEN sent > 0 THEN lease ELSE deadline END AS deadline FROM questions WHERE id = ? AND wire IS NOT NULL", id,
    ).toArray();
    if (!row || row.deadline <= Date.now()) {
      this.cancel(id);
      return null;
    }
    const pending = Promise.withResolvers<Frame | null>();
    this.readers.set(id, pending.resolve);
    this.uploads.get(id)?.demand?.();
    const timer = setTimeout(() => this.cancel(id), Math.max(0, row.deadline - Date.now()));
    try {
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      this.readers.delete(id);
    }
  }

  // No await between testing the lease, advancing the offset and satisfying
  // demand. Once bytes start, only this generation can finish by the deadline.
  offer(id: string, generation: number, offset: number, frame: Frame) {
    if (this.uploads.has(id)) return 409;
    return this.deliver(id, generation, offset, frame);
  }

  private deliver(id: string, generation: number, offset: number, frame: Frame) {
    const [row] = this.sql.exec<{ audioBytes: number }>(
      `SELECT audioBytes FROM questions WHERE id = ? AND wire IS NOT NULL AND generation = ?
       AND sent = ? AND deadline > ? AND lease > ?`,
      id, generation, offset, Date.now(), Date.now(),
    ).toArray();
    if (!row || generation <= 0) return 409;
    const end = offset + frame.bytes.length;
    if (end > (row.audioBytes || 1024 * 1024)) return 413;
    if (row.audioBytes && frame.status < 300 && frame.last !== (end === row.audioBytes)) return 409;
    const accept = this.readers.get(id);
    if (!accept) return 429;
    this.sql.exec(`UPDATE questions SET sent = ?, lease = MIN(deadline, ?),
      wire = CASE WHEN ? THEN NULL ELSE wire END WHERE id = ?`,
      end, Date.now() + Number(this.env.LEASE_MS), Number(frame.last), id);
    this.readers.delete(id);
    accept(frame);
    return 204;
  }

  progress(id: string) {
    const row = this.sql.exec<{ active: number; sent: number }>(
      "SELECT wire IS NOT NULL AS active, sent FROM questions WHERE id = ?", id,
    ).one();
    const upload = this.uploads.get(id);
    return { ...row, reading: this.readers.has(id), uploading: !!upload,
      pending: upload?.pending ?? 0, waits: upload?.waits ?? 0 };
  }

  // Consume the independent collector's HTTP body in its own request.
  // Only bounded byte arrays cross to the waiting request, never its I/O handles.
  async fetch(request: Request) {
    const [id, version] = new URL(request.url).pathname.split("/").slice(-2);
    const generation = Number(version);
    const [claim] = this.sql.exec<{ audioBytes: number; lease: number; deadline: number }>(
      `SELECT audioBytes, lease, deadline FROM questions WHERE id = ? AND wire IS NOT NULL
       AND generation = ? AND sent = 0 AND audioBytes > 0 AND lease > ?`,
      id, generation, Date.now(),
    ).toArray();
    if (!claim || generation <= 0 || this.uploads.has(id) || !request.body) return empty(409);
    const reader = request.body.getReader({ mode: "byob" });
    const stopped = Promise.withResolvers<null>();
    const upload = { stop: () => stopped.resolve(null), pending: 0, waits: 0, demand: undefined as (() => void) | undefined };
    this.uploads.set(id, upload);
    const receipt = request.headers.get(receiptHeader)!;
    const mime = request.headers.get("content-type")!;
    let offset = 0, peak = 0, chunks = 0;
    let timer = setTimeout(upload.stop, Math.max(0, claim.lease - Date.now()));
    try {
      while (offset < claim.audioBytes) {
        const remaining = claim.audioBytes - offset;
        // Reserve a byte for the EOF probe before committing the last frame.
        const capacity = remaining >= 65_536 ? Math.min(65_536, remaining - 1) : remaining;
        const part = await Promise.race([reader.read(new Uint8Array(capacity)), stopped.promise]);
        if (!part || part.done || !part.value.length) return empty(409);
        const bytes = part.value;
        upload.pending = bytes.buffer.byteLength;
        const last = bytes.length === remaining;
        peak = Math.max(peak, upload.pending + Number(last));
        if (last) {
          const eof = await Promise.race([reader.read(new Uint8Array(1)), stopped.promise]);
          if (!eof) return empty(409);
          if (!eof.done) return empty(413);
        }
        if (!this.readers.has(id)) {
          upload.waits++;
          const demand = Promise.withResolvers<void>();
          upload.demand = demand.resolve;
          const ready = await Promise.race([demand.promise, stopped.promise]);
          upload.demand = undefined;
          if (ready === null) return empty(409);
        }
        const status = this.deliver(id, generation, offset, { status: 200, receipt, mime, bytes, last });
        if (status !== 204) return empty(status);
        upload.pending = 0;
        offset += bytes.length;
        chunks++;
        clearTimeout(timer);
        timer = setTimeout(upload.stop, Math.max(0, Math.min(Number(this.env.LEASE_MS), claim.deadline - Date.now())));
      }
      return Response.json({ offset, peak, chunks, waits: upload.waits });
    } finally {
      clearTimeout(timer);
      this.uploads.delete(id);
      if (offset !== claim.audioBytes) this.cancel(id);
      void reader.cancel().catch(() => {});
    }
  }
}

interface Installation {
  config: CommunityConfig;
  installationId: string;
  site: string;
  recognition: string;
  prior: string;
  stale: string;
}

function scope({ config, installationId }: Installation) {
  return { installationId, communityId: config.communityId, configurationSha256: hashJson(config) };
}

// These identities exist only inside this Miniflare. No request can select
// a role or installation in the deployed Worker.
export default {
  async fetch(request: Request, env: Env) {
    const sites = JSON.parse(env.SITES) as Installation[];
    const [, , , communityId, verb, id, generation, offset, last] = new URL(request.url).pathname.split("/");
    const current = sites.find(s => s.config.communityId === communityId);
    const channel = request.headers.get("x-fixture-peer");
    const capability: CollectorCapability = {
      async verifyPeer() {
        for (const s of sites) {
          if (channel === s.recognition) return { ...scope(s), role: "recognition" };
          if (channel === s.site) return { ...scope(s), role: "site" };
          if (channel === s.prior) return { ...scope(s), role: "site", installationId: "retired" };
          if (channel === s.stale) return { ...scope(s), role: "site", configurationSha256: hashJson("old") };
        }
        return null;
      },
      async current() { return current; },
      mailbox: (key: string) => env.MAIL.getByName(key),
    };
    const injected = env.ENABLED === "true" ? { [collectorCapability]: capability } : {};
    if (verb !== "progress" && verb !== "frame")
      return recognitionWorker.fetch(request as Parameters<typeof recognitionWorker.fetch>[0],
        injected as unknown as Parameters<typeof recognitionWorker.fetch>[1]);

    // Only the old frame-by-frame control and instrumentation stay local.
    if (!current || channel !== current.site || env.ENABLED !== "true") return empty(403);
    const box = env.MAIL.getByName(hashJson(scope(current)));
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
