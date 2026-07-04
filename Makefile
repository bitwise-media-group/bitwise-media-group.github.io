# Copyright 2026 Bitwise Media Group Ltd
# SPDX-License-Identifier: MIT

# github.io — the org's OSS documentation site (Zensical via uv) plus the
# bw-signup Cloudflare Worker. The canonical lint/build/test/e2e/ci/pr contract
# comes from the shared Makefile library's docs-site archetype
# (bitwise-media-group/make), consumed as the make/ submodule and included below.
# Prose lint, license headers, the site build, and `serve` (docs-only preview)
# all come from the library; only the signup worker and the full local dev stack
# (`make dev`) stay repo-local.
include make/docs-site.mk

# ---- repo-local: the bw-signup Cloudflare Worker ----------------------------

# Dependencies for the signup worker (worker/ has its own package.json).
# Mirrors the library's node_modules target; re-runs only when its manifests change.
worker/node_modules: worker/package.json worker/package-lock.json
	@ cd worker && npm ci --no-fund
	@ touch worker/node_modules

# Full local dev stack: the docs site (library `serve` renders docs only) plus
# the signup worker. `make serve` still gives a docs-only preview with no worker.
.PHONY: dev
dev: sync worker/node_modules ## serve the docs site + local signup worker (Ctrl+C stops both)
	@ cd worker && npm run migrate:local >/dev/null
	@ trap 'kill 0' INT TERM EXIT; \
	  ( cd worker && npx wrangler dev --port 8787 ) & \
	  uv run zensical serve
