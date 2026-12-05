CREATE TABLE IF NOT EXISTS branches (
    id text PRIMARY KEY,
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    address text NOT NULL DEFAULT '',
    phone text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profiles (
    id text PRIMARY KEY,
    email text NOT NULL,
    username text NOT NULL,
    full_name text NOT NULL,
    mobile text,
    role text NOT NULL DEFAULT 'CASHIER'
        CHECK (role IN ('ADMIN', 'SUPER_ADMIN', 'SUPERVISOR', 'CASHIER')),
    branch_id text REFERENCES branches(id) ON DELETE RESTRICT,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACTIVE', 'DISABLED')),
    lang text NOT NULL DEFAULT 'ta' CHECK (lang IN ('ta', 'en', 'bm')),
    limits jsonb NOT NULL DEFAULT '{"maxSingleRM":500,"dailyMaxRM":1500,"editWindowHours":24}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT profiles_username_unique UNIQUE (username)
);

CREATE UNIQUE INDEX IF NOT EXISTS profiles_username_lower_idx ON profiles (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS profiles_mobile_unique_idx ON profiles (mobile) WHERE mobile IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branches_code_lower_idx ON branches (lower(code));

CREATE TABLE IF NOT EXISTS inward_entries (
    id text PRIMARY KEY,
    branch_id text NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    invoice_no text NOT NULL DEFAULT '',
    entry_date date NOT NULL,
    product text NOT NULL CHECK (btrim(product) <> ''),
    qty numeric(12, 3) NOT NULL CHECK (qty > 0),
    rate numeric(12, 2) NOT NULL CHECK (rate >= 0),
    created_by text NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
    created_by_name text NOT NULL DEFAULT '',
    legacy_created_by text NOT NULL DEFAULT '',
    legacy_created_by_name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz
);

CREATE TABLE IF NOT EXISTS outward_entries (
    id text PRIMARY KEY,
    branch_id text NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    entry_date date NOT NULL,
    product text NOT NULL CHECK (btrim(product) <> ''),
    qty numeric(12, 3) NOT NULL CHECK (qty > 0),
    rate numeric(12, 2) NOT NULL CHECK (rate >= 0),
    note text NOT NULL DEFAULT '',
    created_by text NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
    created_by_name text NOT NULL DEFAULT '',
    legacy_created_by text NOT NULL DEFAULT '',
    legacy_created_by_name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    branch_id text REFERENCES branches(id) ON DELETE SET NULL,
    actor_id text REFERENCES profiles(id) ON DELETE SET NULL,
    actor_name text NOT NULL DEFAULT '',
    action text NOT NULL,
    detail text NOT NULL DEFAULT '',
    source_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS legacy_imports (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id text NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
    source_id text NOT NULL,
    branches_imported integer NOT NULL,
    entries_imported integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, source_id)
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
    key text PRIMARY KEY,
    window_start timestamptz NOT NULL,
    attempts integer NOT NULL CHECK (attempts > 0)
);

CREATE INDEX IF NOT EXISTS auth_rate_limits_window_idx ON auth_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS inward_branch_date_idx ON inward_entries (branch_id, entry_date);
CREATE INDEX IF NOT EXISTS inward_owner_date_idx ON inward_entries (created_by, entry_date);
CREATE INDEX IF NOT EXISTS outward_branch_date_idx ON outward_entries (branch_id, entry_date);
CREATE INDEX IF NOT EXISTS outward_owner_date_idx ON outward_entries (created_by, entry_date);
CREATE INDEX IF NOT EXISTS audit_branch_created_idx ON audit_logs (branch_id, created_at DESC);
