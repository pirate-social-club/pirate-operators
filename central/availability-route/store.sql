-- Dedicated private store, separate from the registrar and communities.
-- Each trusted source replaces its entire observation, or clears it on failure.
CREATE TABLE install_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  registration TEXT,
  capacity TEXT,
  signing TEXT,
  publishing TEXT,
  recognition TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  registrar_until TEXT,
  snapshot TEXT
);
INSERT INTO install_state(id) VALUES(1);

-- Invalidate a published answer and any collection still in progress.
CREATE TRIGGER install_changed AFTER UPDATE OF
  registration, capacity, signing, publishing, recognition ON install_state
BEGIN
  UPDATE install_state SET revision=revision+1, snapshot=NULL WHERE id=1;
END;
