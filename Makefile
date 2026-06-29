# one -ignore flag per non-empty line in .licenseignore (quoted to avoid shell globbing)
LICENSE_HOLDER := 'Bitwise Media Group Ltd'
LICENSE_IGNORE := $(foreach pattern,$(shell cat .licenseignore 2>/dev/null),-ignore '$(pattern)')

.DEFAULT_GOAL := help

.PHONY: help
help: ## list available targets
	@ grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-10s\033[0m %s\n", $$1, $$2}'

.PHONY: pr
pr: fmt lint build commit  ## local pull request gate; always run before opening a pull request

.PHONY: ci
ci: lint build test ## continuous integration gate

.PHONY: commit
commit: ## run ./commit.sh (agent-prepared commit batch) if present
	@ if [ -x ./commit.sh ]; then ./commit.sh; fi

# Install the pinned Node tools exactly as locked in package-lock.json.
# Re-runs only when package.json / the lockfile change.
node_modules: package.json package-lock.json
	@ npm ci --ignore-scripts --no-fund
	@ touch node_modules

.PHONY: fmt
fmt: node_modules ## format markdown and yaml files in the repo
	@ go tool addlicense -c $(LICENSE_HOLDER) -l mit -s=only $(LICENSE_IGNORE) .
	@ npm run format
	@ npm run lint:fix

.PHONY: lint
lint: node_modules ## lint documentation in the repo
	@ npm run lint
	@ npm run format:check

.PHONY: test
test: ## not supported by this repository
	@ echo 'notice: not supported by this repository'

.PHONY: build
build: docs ## builds the documentation for the bitwise media group oss

sync: pyproject.toml uv.lock
	@ uv run sync

.PHONY: docs
docs: sync ## builds the documentation for the bitwise media group oss
	@ uv run zensical build

# Dependencies for the signup worker (worker/ has its own package.json).
# Mirrors the root node_modules target; re-runs only when its manifests change.
worker/node_modules: worker/package.json worker/package-lock.json
	@ cd worker && npm ci --no-fund
	@ touch worker/node_modules

.PHONY: serve
serve: sync worker/node_modules ## serve the docs site + local signup worker (Ctrl+C stops both)
	@ cd worker && npm run migrate:local >/dev/null
	@ trap 'kill 0' INT TERM EXIT; \
	  ( cd worker && npx wrangler dev --port 8787 ) & \
	  uv run zensical serve
