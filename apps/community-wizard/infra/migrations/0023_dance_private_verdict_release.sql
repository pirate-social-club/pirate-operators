-- Additive installed private Dance visibility choice and conditional video release state.
-- Existing capture, review, consent, guard and host tables are retained in 0016/0017/0022.

CREATE TABLE dance_private_visibility (
 review_id TEXT PRIMARY KEY REFERENCES dance_reviews(review_id),
 community_id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 show_publicly_if_passed INTEGER NOT NULL CHECK(show_publicly_if_passed IN (0,1)),
 choice_revision INTEGER NOT NULL CHECK(choice_revision >= 1),
 updated_at_ms INTEGER NOT NULL
);

CREATE TABLE dance_private_video_releases (
 review_id TEXT PRIMARY KEY REFERENCES dance_reviews(review_id),
 community_id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 verdict_command_id TEXT NOT NULL UNIQUE,
 choice_revision INTEGER NOT NULL,
 show_publicly_if_passed INTEGER NOT NULL CHECK(show_publicly_if_passed IN (0,1)),
 release_state TEXT NOT NULL CHECK(release_state IN ('pending','not_applicable','private_kept','released','not_permitted','failed')),
 released_media_id TEXT UNIQUE,
 staged_media_id TEXT,
 staged_rendition_key TEXT,
 attempt_count INTEGER NOT NULL DEFAULT 0,
 reason TEXT,
 recorded_at_ms INTEGER NOT NULL
);

INSERT INTO setup_schema(version) VALUES(23);
