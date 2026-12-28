-- Add dedicated columns for connection errors, internal runtime state, and encrypted DPoP keypairs.
ALTER TABLE public.mcp_sessions
    ADD COLUMN IF NOT EXISTS error TEXT,
    ADD COLUMN IF NOT EXISTS runtime_state JSONB,
    ADD COLUMN IF NOT EXISTS dpop JSONB;
