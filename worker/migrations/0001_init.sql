-- Copyright 2026 Bitwise Media Group Ltd
-- SPDX-License-Identifier: MIT

-- Double opt-in waitlist schema for the landing-page "Notify me" form.
-- GDPR minimization: email + status + timestamps + source only; no raw IP/UA.

CREATE TABLE subscribers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT    NOT NULL UNIQUE,            -- normalized: trim + lowercase
  status       TEXT    NOT NULL DEFAULT 'pending', -- 'pending' | 'confirmed'
  source       TEXT    NOT NULL DEFAULT 'home',
  created_at   INTEGER NOT NULL,                   -- unix seconds
  confirmed_at INTEGER,
  last_sent_at INTEGER,                            -- resend throttle
  send_count   INTEGER NOT NULL DEFAULT 0          -- resend cap (open-relay guard)
);

CREATE TABLE verification_tokens (
  token_hash    TEXT    PRIMARY KEY,               -- sha256 hex of the opaque token
  subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER                            -- single-use marker
);

CREATE INDEX idx_subscribers_status ON subscribers(status);
CREATE INDEX idx_tokens_subscriber ON verification_tokens(subscriber_id);
