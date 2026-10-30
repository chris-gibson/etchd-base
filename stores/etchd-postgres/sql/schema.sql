-- etchd-postgres schema. Safe to run again: every statement is IF NOT EXISTS or idempotent.

CREATE TABLE IF NOT EXISTS etchd_resources (
  type            text        NOT NULL,
  id              text        COLLATE "C" NOT NULL,  -- byte order, so listByOwner pages in code point order
  owner_id        text        NOT NULL,
  version         integer     NOT NULL,
  deleted         boolean     NOT NULL DEFAULT false,
  action          text        NOT NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  updated_by      text        NOT NULL,
  impersonated_by text,
  resource        jsonb       NOT NULL,
  PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS etchd_resources_owner
  ON etchd_resources (type, owner_id, id) WHERE NOT deleted;

CREATE TABLE IF NOT EXISTS etchd_journal (
  clock       bigint      PRIMARY KEY,
  type        text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resource    jsonb       NOT NULL,  -- full StoredResource snapshot after the write
  meta        jsonb       NOT NULL
);
CREATE INDEX IF NOT EXISTS etchd_journal_type
  ON etchd_journal (type, clock);

-- A single row, locked as the last step of each commit to hand out clocks, so commit order is clock order
CREATE TABLE IF NOT EXISTS etchd_clock (
  only_row    boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  last_clock  bigint  NOT NULL DEFAULT 0
);
INSERT INTO etchd_clock DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS etchd_idempotency (
  type         text        NOT NULL,
  key          text        NOT NULL,
  id           text        NOT NULL,
  request_hash text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (type, key)
);
