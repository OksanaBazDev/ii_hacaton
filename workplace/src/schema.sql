-- Схема ядра рабочего места (черновик). SQLite + FTS5 + sqlite-vec.

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_role (
  org_id    TEXT NOT NULL REFERENCES organization(id),
  tenant_id TEXT NOT NULL,
  relation  TEXT NOT NULL,            -- client | partner | contractor
  PRIMARY KEY (org_id, tenant_id, relation)
);

CREATE TABLE IF NOT EXISTS project (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  parent_id     TEXT REFERENCES project(id),
  kind          TEXT NOT NULL,        -- product | engagement | business | learning
  org_parent    TEXT,                 -- структурная принадлежность, если расходится с деревом
  client_org_id TEXT REFERENCES organization(id),
  our_role      TEXT,                 -- developer | integrator | owner
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS person (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

-- Реестр видов идентичностей: добавляется строкой, без правки кода.
CREATE TABLE IF NOT EXISTS identity_kind (
  kind       TEXT PRIMARY KEY,          -- email | telegram | phone | jira | ...
  title      TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'tenant', -- global | tenant
  priority   INTEGER NOT NULL DEFAULT 50,    -- меньше = раньше в разрешении
  normalizer TEXT,                            -- email | phone | handle | text
  enabled    INTEGER NOT NULL DEFAULT 1
);

-- Идентичности человека: почта, имя в ВКС, ключ участника.
-- Почта глобальна (tenant_scope = ''), имя — в пределах тенанта.
CREATE TABLE IF NOT EXISTS person_identity (
  person_id    TEXT NOT NULL REFERENCES person(id),
  kind         TEXT NOT NULL,
  value        TEXT NOT NULL,
  tenant_scope TEXT NOT NULL DEFAULT '',
  source       TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (kind, value, tenant_scope)
);
CREATE INDEX IF NOT EXISTS person_identity_person ON person_identity(person_id);

-- Заметки о человеке: факт (проверяемое) или впечатление (субъективное).
CREATE TABLE IF NOT EXISTS person_note (
  id         TEXT PRIMARY KEY,
  person_id  TEXT NOT NULL REFERENCES person(id),
  tenant_id  TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL DEFAULT 'fact',   -- fact | impression
  text       TEXT NOT NULL,
  source     TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS person_tag (
  person_id TEXT NOT NULL REFERENCES person(id),
  tag       TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (person_id, tag, tenant_id)
);

CREATE TABLE IF NOT EXISTS person_role (
  person_id TEXT NOT NULL REFERENCES person(id),
  tenant_id TEXT NOT NULL,
  role      TEXT NOT NULL,
  since     TEXT,
  PRIMARY KEY (person_id, tenant_id, role)
);

CREATE TABLE IF NOT EXISTS meeting (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT REFERENCES tenant(id),
  project_id  TEXT REFERENCES project(id),
  title       TEXT,
  started_at  TEXT,
  ended_at    TEXT,
  platform    TEXT,
  source_path TEXT,
  imported_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS segment (
  id          TEXT PRIMARY KEY,
  meeting_id  TEXT NOT NULL REFERENCES meeting(id),
  idx         INTEGER NOT NULL,
  start_sec   REAL,
  end_sec     REAL,
  speaker_raw TEXT,
  person_id   TEXT REFERENCES person(id),
  text        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS segment_meeting ON segment(meeting_id, idx);

CREATE TABLE IF NOT EXISTS contact_event (
  id         TEXT PRIMARY KEY,
  person_id  TEXT REFERENCES person(id),
  meeting_id TEXT REFERENCES meeting(id),
  at         TEXT,
  channel    TEXT,
  topic      TEXT
);

CREATE TABLE IF NOT EXISTS extract (
  id          TEXT PRIMARY KEY,
  meeting_id  TEXT REFERENCES meeting(id),
  kind        TEXT NOT NULL,          -- task | decision | obligation | question | risk | fact | contact
  payload     TEXT NOT NULL,          -- JSON
  confidence  REAL NOT NULL,
  status      TEXT NOT NULL DEFAULT 'proposed', -- proposed | accepted | rejected
  dedupe_key  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  decided_at  TEXT,
  extractor   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS extract_status ON extract(status, kind);

CREATE TABLE IF NOT EXISTS evidence (
  extract_id TEXT NOT NULL REFERENCES extract(id),
  segment_id TEXT NOT NULL REFERENCES segment(id),
  PRIMARY KEY (extract_id, segment_id)
);

CREATE TABLE IF NOT EXISTS task (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT REFERENCES tenant(id),
  project_id        TEXT REFERENCES project(id),
  title             TEXT NOT NULL,
  description       TEXT,
  status            TEXT NOT NULL DEFAULT 'open',   -- open | in_progress | blocked | done | cancelled
  priority          TEXT NOT NULL DEFAULT 'normal', -- low | normal | high
  assignee          TEXT REFERENCES person(id),
  due               TEXT,
  created_at        TEXT,
  updated_at        TEXT,
  closed_at         TEXT,
  source_extract_id TEXT REFERENCES extract(id)
);

-- Внешние привязки: куда задача отправлена (Jira, Linear, ...).
CREATE TABLE IF NOT EXISTS external_link (
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  system      TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url         TEXT,
  synced_at   TEXT,
  PRIMARY KEY (entity_type, entity_id, system)
);

-- Коннекторы внешних систем: добавляются и выключаются без правки кода.
CREATE TABLE IF NOT EXISTS connector (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,          -- file | jira | webhook
  title      TEXT NOT NULL,
  config     TEXT NOT NULL DEFAULT '{}',
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decision (
  id                TEXT PRIMARY KEY,
  project_id        TEXT REFERENCES project(id),
  title             TEXT NOT NULL,
  context           TEXT,
  options           TEXT,
  chosen            TEXT,
  rationale         TEXT,
  decided_at        TEXT,
  status            TEXT NOT NULL DEFAULT 'active',
  source_extract_id TEXT REFERENCES extract(id)
);

CREATE TABLE IF NOT EXISTS obligation (
  id                TEXT PRIMARY KEY,
  project_id        TEXT REFERENCES project(id),
  from_person       TEXT REFERENCES person(id),
  to_person         TEXT REFERENCES person(id),
  what              TEXT NOT NULL,
  due               TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  source_extract_id TEXT REFERENCES extract(id)
);

CREATE TABLE IF NOT EXISTS link (
  from_type TEXT NOT NULL,
  from_id   TEXT NOT NULL,
  to_type   TEXT NOT NULL,
  to_id     TEXT NOT NULL,
  kind      TEXT NOT NULL,
  PRIMARY KEY (from_type, from_id, to_type, to_id, kind)
);

CREATE TABLE IF NOT EXISTS label (
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  dimension   TEXT NOT NULL,
  value       TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, dimension, value)
);

CREATE TABLE IF NOT EXISTS event (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  type        TEXT NOT NULL,
  entity_type TEXT,
  entity_id   TEXT,
  payload     TEXT
);

-- Полнотекстовый индекс: триграммы, чтобы работала русская морфология.
CREATE VIRTUAL TABLE IF NOT EXISTS segment_fts USING fts5(
  segment_id UNINDEXED,
  text,
  tokenize = 'trigram'
);

-- Векторный индекс: rowid совпадает с rowid таблицы segment.
CREATE VIRTUAL TABLE IF NOT EXISTS segment_vec USING vec0(
  embedding float[1024]
);
