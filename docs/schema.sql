
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ---------------------------------------------------------------------------
-- Tenants (subsidiaries / API consumers) — NEW for AWS multi-tenant
-- Today's app has no tenant_id; treat current product as one default tenant.
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,                       -- e.g. 'Advanced Energy'
    tenant_slug     TEXT NOT NULL UNIQUE,               -- e.g. 'ae_default' — used in cache keys
    region          TEXT,                                 -- optional: 'APAC', 'EMEA', 'NA'
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- API keys per tenant. Plaintext key lives in Secrets Manager / API Gateway;
-- only a hash is stored here for lookup + revocation.
-- (Step 1 plan listed api_key_hash on tenants; separate table is cleaner.)
CREATE TABLE api_keys (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    key_hash        TEXT NOT NULL UNIQUE,               -- sha256 of the actual key
    label           TEXT,                                  -- e.g. 'production', 'staging'
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at      TIMESTAMPTZ
);
CREATE INDEX idx_api_keys_tenant ON api_keys(tenant_id);

-- ---------------------------------------------------------------------------
-- End-users (maps from today's Chroma ae_users)
-- Today's fields: id, email, passwordHash, firstName, lastName, createdAt
-- ---------------------------------------------------------------------------
CREATE TABLE users (
    id              TEXT PRIMARY KEY,                      -- keep usr_… ids from today OR switch to UUID later
    email           TEXT NOT NULL UNIQUE,
    password_hash   TEXT NOT NULL,                       -- bcrypt (same as today)
    first_name      TEXT NOT NULL DEFAULT '',
    last_name       TEXT NOT NULL DEFAULT '',
    tenant_id       UUID REFERENCES tenants(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at   TIMESTAMPTZ
);
CREATE INDEX idx_users_tenant ON users(tenant_id);

-- ---------------------------------------------------------------------------
-- Chat sessions (maps from today's ae_sessions type=user_session)
-- Today's fields: id, userId, title, createdAt, messages[]
-- Message bodies can stay JSON here during migration; later move heavy text
-- to object storage / OpenSearch if needed. Vectors stay out of Postgres.
-- ---------------------------------------------------------------------------
CREATE TABLE sessions (
    id              TEXT PRIMARY KEY,                      -- sess_… ids from today
    tenant_id       UUID REFERENCES tenants(id) ON DELETE SET NULL,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'Untitled project',
    messages_json   JSONB NOT NULL DEFAULT '[]'::jsonb,  -- SessionMessage[] (see openapi.yaml)
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_sessions_user ON sessions(user_id, updated_at DESC);
CREATE INDEX idx_sessions_tenant ON sessions(tenant_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- Query telemetry (maps from today's ae_query_logs / inMemoryQueryLogs)
-- Today's fields: id, query, sessionId, userId, fromCache, similarityScore,
--                 responseTimeMs, timestamp, sources, answer(≤500)
-- AWS writes this async (SQS → Lambda → batch insert), not on the hot path.
-- cache_layer replaces fromCache boolean once Redis/OpenSearch exist.
-- ---------------------------------------------------------------------------
CREATE TABLE query_events (
    id              TEXT PRIMARY KEY,                      -- qlog_… ids from today, or use BIGSERIAL later
    tenant_id       UUID REFERENCES tenants(id) ON DELETE SET NULL,
    session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    user_id         TEXT,                                  -- usr_… or 'guest'
    query_text      TEXT NOT NULL,
    answer_preview  TEXT,                                  -- ≤500 chars like today
    sources_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    from_cache      BOOLEAN NOT NULL DEFAULT FALSE,       -- kept for parity with today
    cache_layer     TEXT CHECK (
                        cache_layer IS NULL
                        OR cache_layer IN ('L1_redis', 'L2_opensearch', 'L2_chroma', 'L3_llm')
                    ),
    similarity_score DOUBLE PRECISION NOT NULL DEFAULT 0,
    latency_ms      INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_query_events_created ON query_events(created_at DESC);
CREATE INDEX idx_query_events_tenant_time ON query_events(tenant_id, created_at DESC);
CREATE INDEX idx_query_events_layer_time ON query_events(cache_layer, created_at DESC);
CREATE INDEX idx_query_events_from_cache ON query_events(from_cache);

-- ---------------------------------------------------------------------------
-- Feedback (optional — UI uses liked / disliked, matches openapi.yaml)
-- ---------------------------------------------------------------------------
CREATE TABLE feedback (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE SET NULL,
    session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    query_text      TEXT,
    rating          TEXT NOT NULL CHECK (rating IN ('liked', 'disliked')),
    comment         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_feedback_tenant ON feedback(tenant_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Seed: one default tenant so existing single-tenant app can migrate cleanly
-- ---------------------------------------------------------------------------
INSERT INTO tenants (id, name, tenant_slug, region)
VALUES (
    '00000000-0000-4000-8000-000000000001',
    'Advanced Energy',
    'ae_default',
    'GLOBAL'
);
