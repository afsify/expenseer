CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  password_hash text NOT NULL,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plans (
  code text PRIMARY KEY,
  name text NOT NULL
);
INSERT INTO plans (code, name) VALUES ('free', 'Free');

CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  locale text NOT NULL DEFAULT 'en-IN' CHECK (locale = 'en-IN'),
  time_zone text NOT NULL DEFAULT 'Asia/Kolkata' CHECK (time_zone = 'Asia/Kolkata'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  role text NOT NULL CHECK (role = 'owner'),
  show_archived_accounts boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE subscriptions (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
  plan_code text NOT NULL REFERENCES plans(code) CHECK (plan_code = 'free'),
  status text NOT NULL CHECK (status = 'active'),
  started_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operational_admins (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash char(64) PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  csrf_token char(64) NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE local_auth_tokens (
  token_hash char(64) PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  purpose text NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at timestamptz NOT NULL,
  UNIQUE (user_id, purpose)
);