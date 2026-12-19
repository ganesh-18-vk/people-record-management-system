CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(80) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS people (
  id SERIAL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  phone VARCHAR(25) NOT NULL,
  address TEXT,
  notes TEXT,
  room_number VARCHAR(10),
  num_people INTEGER NOT NULL DEFAULT 1,
  check_in TIMESTAMP NULL,
  check_out TIMESTAMP NULL,
  payment_method VARCHAR(20) NOT NULL DEFAULT 'cash',
  created_by_id INTEGER NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS person_members (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,
  aadhaar_encrypted TEXT,
  aadhaar_last4 VARCHAR(4),
  UNIQUE (person_id, slot)
);

CREATE TABLE IF NOT EXISTS documents (
  id SERIAL PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  original_name VARCHAR(255) NOT NULL,
  blob_key TEXT UNIQUE NOT NULL,
  content_type VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
  category VARCHAR(32) NOT NULL DEFAULT 'document',
  member_slot INTEGER NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_people_name ON people (name);
CREATE INDEX IF NOT EXISTS ix_people_phone ON people (phone);
CREATE INDEX IF NOT EXISTS ix_people_room_number ON people (room_number);
CREATE INDEX IF NOT EXISTS ix_person_members_last4 ON person_members (aadhaar_last4);
