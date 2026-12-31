-- Roll back to v1, preserving only its short account grants. Run as one migration.
CREATE TABLE code_share_next (
  account_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  share_id TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash) = 64),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at > issued_at AND expires_at <= issued_at + 3600),
  revoked_at INTEGER,
  after_id INTEGER NOT NULL,
  latest_id INTEGER
);
INSERT INTO code_share_next (account_id,user_id,address,share_id,key_hash,issued_at,expires_at,revoked_at,after_id,latest_id)
SELECT account_id,user_id,address,share_id,key_hash,issued_at,expires_at,revoked_at,after_id,latest_id FROM code_share WHERE account_id IS NOT NULL AND expires_at IS NOT NULL;

DROP TRIGGER IF EXISTS code_share_delivery;
DROP TRIGGER IF EXISTS code_share_account_insert;
DROP TRIGGER IF EXISTS code_share_account_change;
DROP TRIGGER IF EXISTS code_share_account_delete;
DROP TRIGGER IF EXISTS code_share_user_insert;
DROP TRIGGER IF EXISTS code_share_user_change;
DROP TRIGGER IF EXISTS code_share_user_delete;
DROP TABLE code_share;
ALTER TABLE code_share_next RENAME TO code_share;
CREATE INDEX IF NOT EXISTS code_share_owner ON code_share(user_id);

-- Track the envelope at insert time, including SAVING rows. Never fall back
-- to older mail on a delete, incomplete delivery or missing code.
CREATE TRIGGER IF NOT EXISTS code_share_delivery AFTER INSERT ON email
WHEN NEW.type = 0 AND NEW.status IN (0,6)
BEGIN
  UPDATE code_share SET latest_id = NEW.email_id
   WHERE account_id = NEW.account_id AND user_id = NEW.user_id
     AND address = NEW.to_email COLLATE NOCASE
     AND revoked_at IS NULL AND unixepoch() >= issued_at AND unixepoch() < expires_at
     AND NEW.email_id > coalesce(latest_id, after_id)
     AND unixepoch(NEW.create_time) >= issued_at AND unixepoch(NEW.create_time) < expires_at;
END;

-- Deletion, restoration, reassignment and disable/re-enable must not revive a grant.
CREATE TRIGGER IF NOT EXISTS code_share_account_change
AFTER UPDATE OF account_id, user_id, email, status, is_del ON account
WHEN OLD.account_id <> NEW.account_id OR OLD.user_id <> NEW.user_id OR OLD.email <> NEW.email
  OR OLD.status <> NEW.status OR OLD.is_del <> NEW.is_del
BEGIN
  DELETE FROM code_share WHERE account_id = OLD.account_id;
END;
CREATE TRIGGER IF NOT EXISTS code_share_account_delete AFTER DELETE ON account
BEGIN
  DELETE FROM code_share WHERE account_id = OLD.account_id;
END;
CREATE TRIGGER IF NOT EXISTS code_share_user_change
AFTER UPDATE OF user_id, email, status, is_del, type, password ON user
WHEN OLD.user_id <> NEW.user_id OR OLD.email <> NEW.email OR OLD.status <> NEW.status
  OR OLD.is_del <> NEW.is_del OR OLD.type <> NEW.type OR OLD.password <> NEW.password
BEGIN
  DELETE FROM code_share WHERE user_id = OLD.user_id;
END;
CREATE TRIGGER IF NOT EXISTS code_share_user_delete AFTER DELETE ON user
BEGIN
  DELETE FROM code_share WHERE user_id = OLD.user_id;
END;
