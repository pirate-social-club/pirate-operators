import { DurableObject } from "cloudflare:workers";
import { hashJson, integer, publicId } from "../packages/community/common.ts";
import type { CanonicalWireRequest } from "../packages/recognition/canonical-protocol.ts";
import type { CollectorFrame as Frame } from "./shared-recognition-collector.ts";

const receiptHeader = "x-pirate-canonical-receipt";
const empty = (status: number) => new Response(null, { status });

// Only a pending pull lives in memory. A reconstructed object cannot resume
// the old HTTP response. Keep its wire hash until the signature expires.
export class Mailbox extends DurableObject<{ LEASE_MS?: string }> {
  private readonly leaseMs: number;
  private sql = this.ctx.storage.sql;
  private waits = new Map<string, (ready: boolean) => void>();
  private readers = new Map<string, (frame: Frame | null) => void>();

  private uploads = new Map<string, {
    stop: () => void; demand?: () => void; pending: number; waits: number;
  }>();

  constructor(ctx: DurableObjectState, env: { LEASE_MS?: string }) {
    super(ctx, env);
    this.leaseMs = integer(Number(env.LEASE_MS ?? 5_000), 1, 30_000);
    this.sql.exec("CREATE TABLE IF NOT EXISTS challenges (nonce TEXT PRIMARY KEY, target TEXT, expiry INTEGER)");
    // Keep the original three-column insert usable on rollback. Older
    // challenges retain their expiry and count against the global limit.
    this.sql.exec("CREATE TABLE IF NOT EXISTS challenge_budget (nonce TEXT PRIMARY KEY, verb TEXT, checks INTEGER DEFAULT 0)");
    this.sql.exec("DELETE FROM challenge_budget WHERE nonce NOT IN (SELECT nonce FROM challenges)");
    this.sql.exec("INSERT OR IGNORE INTO challenge_budget(nonce) SELECT nonce FROM challenges");
    this.sql.exec("CREATE TABLE IF NOT EXISTS admissions (nonce TEXT PRIMARY KEY, expiry INTEGER)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, wire TEXT, audioBytes INTEGER, expiry INTEGER, deadline INTEGER,
      generation INTEGER DEFAULT 0, lease INTEGER DEFAULT 0, sent INTEGER DEFAULT 0
    )`);
    this.sql.exec("UPDATE questions SET wire = NULL WHERE wire IS NOT NULL");
  }

  // Partition the 64 pending slots by operation, never by question ID or
  // generation. A backlog of polls cannot crowd out answers or cancellations.
  challenge(target: string, verb: string) {
    const now = Date.now();
    this.sql.exec("DELETE FROM challenges WHERE expiry <= ?", now);
    this.sql.exec("DELETE FROM challenge_budget WHERE nonce NOT IN (SELECT nonce FROM challenges)");
    const limit = verb === "collect" ? 24 : verb === "open" ? 16 : 8;
    const { total, pending } = this.sql.exec<{ total: number; pending: number }>(
      `SELECT COUNT(*) AS total, COUNT(CASE WHEN verb = ? THEN 1 END) AS pending
       FROM challenges LEFT JOIN challenge_budget USING(nonce)`, verb,
    ).one();
    if (total >= 64 || pending >= limit) return null;
    const nonce = publicId(), expiresAt = now + 10_000;
    this.sql.exec("INSERT INTO challenges VALUES(?,?,?)", nonce, target, expiresAt);
    this.sql.exec("INSERT INTO challenge_budget(nonce,verb) VALUES(?,?)", nonce, verb);
    return { nonce, expiresAt };
  }

  // Charge before signature recovery, even for concurrent attempts. Only a
  // verified proof may consume the nonce and acquire an admission slot.
  beginProof(target: string, nonce: string, expiresAt: number) {
    return this.sql.exec(`UPDATE challenge_budget SET checks = checks + 1
      WHERE checks < 3 AND nonce IN (
        SELECT nonce FROM challenges WHERE nonce = ? AND target = ? AND expiry = ? AND expiry > ?
      )`,
      nonce, target, expiresAt, Date.now()).rowsWritten === 1;
  }

  consume(target: string, nonce: string, expiresAt: number) {
    const now = Date.now();
    if (!this.sql.exec("DELETE FROM challenges WHERE nonce=? AND target=? AND expiry=? AND expiry>?",
      nonce, target, expiresAt, now).rowsWritten) return false;
    // Bound concurrent admission reads separately from outstanding
    // challenges. A lost Worker cannot keep a slot past proof expiry.
    this.sql.exec("DELETE FROM admissions WHERE expiry <= ?", now);
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM admissions").one().n >= 32) return null;
    this.sql.exec("INSERT INTO admissions VALUES(?,?)", nonce, expiresAt);
    return true;
  }

  releaseAdmission(nonce: string) {
    this.sql.exec("DELETE FROM admissions WHERE nonce=?", nonce);
  }

  // Wait only for a hint. No wire leaves the object and no lease
  // advances until the Worker has checked fresh authority.
  async waitForWork(nonce: string, until: number): Promise<boolean | null> {
    if (this.waits.size >= 8) return null;
    for (;;) {
      this.expire();
      const { next } = this.sql.exec<{ next: number | null }>(
        "SELECT MIN(lease) AS next FROM questions WHERE wire IS NOT NULL AND sent = 0 AND deadline > lease",
      ).one();
      // The Worker’s wait may already be over on this clock. Queued work is still ready.
      if (next !== null && next <= Date.now()) return true;
      if (Date.now() >= until) return false;
      const wake = Promise.withResolvers<boolean>();
      this.waits.set(nonce, wake.resolve);
      const timer = setTimeout(() => wake.resolve(true), Math.max(0, Math.min(until, next ?? until) - Date.now()));
      try {
        if (!await wake.promise) return false;
      } finally {
        clearTimeout(timer);
        this.waits.delete(nonce);
      }
    }
  }

  stopWaiting(nonce: string) {
    this.waits.get(nonce)?.(false);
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
    // Keep every replay marker until signed expiry. Refuse new work at
    // capacity without displacing either live requests or completed IDs.
    const { retained, total, streams } = this.sql.exec<{ retained: number; total: number; streams: number }>(
      `SELECT COUNT(*) AS retained, COUNT(wire) AS total,
       COUNT(CASE WHEN wire IS NOT NULL AND audioBytes > 0 THEN 1 END) AS streams FROM questions`,
    ).one();
    if (retained >= 256 || total >= 8 || (audioBytes && streams >= 2)) return 503;
    this.sql.exec("INSERT INTO questions(id, wire, audioBytes, expiry, deadline) VALUES(?,?,?,?,?)",
      id, body, audioBytes, expiry, deadline);
    for (const wake of this.waits.values()) wake(true);
    return 200;
  }

  collect(proofExpiry: number) {
    this.expire();
    const now = Date.now();
    for (const id of this.uploads.keys()) {
      if (this.sql.exec("SELECT id FROM questions WHERE id = ? AND lease <= ?", id, now).toArray().length)
        this.cancel(id);
    }
    if (Date.now() >= proofExpiry) return null;
    const [claim] = this.sql.exec<{ wire: string; generation: number; leaseUntil: number }>(
      `UPDATE questions SET generation = generation + 1, lease = MIN(deadline, ?)
       WHERE id = (SELECT id FROM questions WHERE wire IS NOT NULL AND sent = 0
         AND lease <= ? ORDER BY rowid LIMIT 1) RETURNING wire, generation, lease AS leaseUntil`,
      now + this.leaseMs, now,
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
      end, Date.now() + this.leaseMs, Number(frame.last), id);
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
        timer = setTimeout(upload.stop, Math.max(0, Math.min(this.leaseMs, claim.deadline - Date.now())));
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
