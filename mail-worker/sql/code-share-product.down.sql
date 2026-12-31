-- v3 -> v2. Drop only incompatible grants. Never extend a grant or turn it into permanent access.
CREATE TABLE code_share_next (
  account_id INTEGER UNIQUE CHECK(account_id IS NULL OR account_id > 0),
  user_id INTEGER NOT NULL,
  address TEXT COLLATE NOCASE PRIMARY KEY NOT NULL,
  share_id TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE CHECK(length(key_hash) = 64),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER CHECK(expires_at IS NULL OR
    (expires_at > issued_at AND expires_at <= issued_at + 3600)),
  revoked_at INTEGER,
  after_id INTEGER NOT NULL,
  latest_id INTEGER,
  base_address TEXT COLLATE NOCASE GENERATED ALWAYS AS (
    CASE WHEN instr(address, '+') > 0 THEN
      substr(address, 1, instr(address, '+') - 1) || substr(address, instr(address, '@'))
    ELSE address END
  ) VIRTUAL
);
INSERT INTO code_share_next (account_id,user_id,address,share_id,key_hash,issued_at,expires_at,revoked_at,after_id,latest_id)
SELECT account_id,user_id,address,share_id,key_hash,issued_at,expires_at,revoked_at,after_id,latest_id FROM code_share
WHERE expires_at IS NULL OR expires_at <= issued_at + 3600;

DROP TRIGGER IF EXISTS code_share_delivery;
DROP TRIGGER IF EXISTS code_share_account_insert;
DROP TRIGGER IF EXISTS code_share_account_change;
DROP TRIGGER IF EXISTS code_share_account_delete;
DROP TRIGGER IF EXISTS code_share_user_insert;
DROP TRIGGER IF EXISTS code_share_user_change;
DROP TRIGGER IF EXISTS code_share_user_delete;
DROP TABLE code_share;
ALTER TABLE code_share_next RENAME TO code_share;
CREATE INDEX code_share_owner ON code_share(user_id);
CREATE INDEX code_share_base ON code_share(base_address);

-- External deliveries insert SAVING (6) before finalization. Internal mail
-- can insert RECEIVE (0) or NOONE (7) directly. Read checks final status.
CREATE TRIGGER code_share_delivery AFTER INSERT ON email
WHEN NEW.type = 0 AND NEW.status IN (0,6,7)
BEGIN
  UPDATE code_share SET latest_id = NEW.email_id
   WHERE address = NEW.to_email COLLATE NOCASE
     AND ((account_id = NEW.account_id AND user_id = NEW.user_id AND NEW.status IN (0,6))
       OR (account_id IS NULL AND NEW.user_id = 0 AND NEW.account_id = 0 AND NEW.status IN (6,7)))
     AND revoked_at IS NULL AND unixepoch() >= issued_at
     AND NEW.email_id > coalesce(latest_id, after_id)
     AND unixepoch(NEW.create_time) >= issued_at
     AND (expires_at IS NULL OR (unixepoch() < expires_at AND unixepoch(NEW.create_time) < expires_at));
END;

-- Even a temporary claim of the address or its +tag base kills the grant.
CREATE TRIGGER code_share_account_insert AFTER INSERT ON account
BEGIN
  DELETE FROM code_share WHERE address = NEW.email OR base_address = NEW.email;
END;
CREATE TRIGGER code_share_account_change
AFTER UPDATE OF account_id, user_id, email, status, is_del ON account
WHEN OLD.account_id <> NEW.account_id OR OLD.user_id <> NEW.user_id OR OLD.email <> NEW.email
  OR OLD.status <> NEW.status OR OLD.is_del <> NEW.is_del
BEGIN
  DELETE FROM code_share WHERE account_id = OLD.account_id OR address = NEW.email OR base_address = NEW.email;
END;
CREATE TRIGGER code_share_account_delete AFTER DELETE ON account
BEGIN
  DELETE FROM code_share WHERE account_id = OLD.account_id;
END;
CREATE TRIGGER code_share_user_insert AFTER INSERT ON user
BEGIN
  DELETE FROM code_share WHERE address = NEW.email OR base_address = NEW.email;
END;
CREATE TRIGGER code_share_user_change
AFTER UPDATE OF user_id, email, status, is_del, type, password ON user
WHEN OLD.user_id <> NEW.user_id OR OLD.email <> NEW.email OR OLD.status <> NEW.status
  OR OLD.is_del <> NEW.is_del OR OLD.type <> NEW.type OR OLD.password <> NEW.password
BEGIN
  DELETE FROM code_share WHERE user_id = OLD.user_id OR address = NEW.email OR base_address = NEW.email;
END;
CREATE TRIGGER code_share_user_delete AFTER DELETE ON user
BEGIN
  DELETE FROM code_share WHERE user_id = OLD.user_id;
END;
