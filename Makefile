# Copyright 2026 Bitwise Media Group Ltd
# SPDX-License-Identifier: MIT

# github.io — the org's OSS documentation site (Zensical via uv) plus the
# bw-signup Cloudflare Worker. Everything lives in mise tasks: the docs-site
# archetype (prose + license policy, site build, serve, pinned tools) comes
# from the shared toolchain submodule at .mise/, selected in the root
# mise.toml; tasks.toml carries the worker dev stack (`make dev`). This
# Makefile is only the thin forwarding shim — `make <task>` == `mise run <task>`.
include .mise/mise.mk
