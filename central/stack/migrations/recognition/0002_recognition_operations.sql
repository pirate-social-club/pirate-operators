-- Additive to schema.sql and applied as its own later migration. An installed
-- service pins schema.sql by hash, so never fold these statements into it.
-- One row for each namespace: what holds the catalog now, and since when.
CREATE TABLE shared_recognition_gate_watch (
 namespace TEXT PRIMARY KEY, holder TEXT NOT NULL, since INTEGER NOT NULL, alerted_at INTEGER
);
-- Append-only history. It names roles, never people, and holds no provider
-- answer, file identifier, community or credential. The holder is a
-- reservation, or 'catalog' when no song is at the gate.
CREATE TABLE shared_recognition_gate_events (
 event_id INTEGER PRIMARY KEY AUTOINCREMENT, namespace TEXT NOT NULL, holder TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('alert','resolved','adopted','late_answer')),
 reason TEXT NOT NULL, actor_role TEXT NOT NULL CHECK(actor_role IN ('service','operator')),
 evidence_sha256 TEXT NOT NULL, held_ms INTEGER, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX shared_recognition_gate_outcome ON shared_recognition_gate_events(namespace,holder,kind,evidence_sha256) WHERE kind<>'alert';
CREATE TRIGGER shared_recognition_gate_events_kept BEFORE DELETE ON shared_recognition_gate_events
BEGIN SELECT RAISE(ABORT,'recognition_gate_event_immutable'); END;
CREATE TRIGGER shared_recognition_gate_events_fixed BEFORE UPDATE ON shared_recognition_gate_events
BEGIN SELECT RAISE(ABORT,'recognition_gate_event_immutable'); END;
