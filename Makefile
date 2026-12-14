# Compose project name of the dev stack. "infra" is what Docker derives from
# the compose-file directory anyway; making it explicit lets a second checkout
# (e.g. a git worktree used to verify in parallel) run its own stack with
# COMPOSE_PROJECT=3dpaint-verify without touching the developer's stack,
# its volumes or its ports (ports/subnet stay in infra/.env).
COMPOSE_PROJECT ?= infra
COMPOSE_FILES := -f infra/compose.yml -f infra/compose.override.yml
COMPOSE := docker compose -p $(COMPOSE_PROJECT) $(COMPOSE_FILES)

# Emit machine-readable stage timings: `[MAKE-TIME] <label> <seconds>s`.
# scripts/verify.sh aggregates them into .tmp/verify-timing.txt (§ step 0 of
# the verify-speed work). Plain command output is unchanged.
timeit = @__t=$$(date +%s); $(1); __rc=$$?; echo "[MAKE-TIME] $(2) $$(( $$(date +%s) - __t ))s"; exit $$__rc
# Dev profile adds infra/compose.dev.yml: the Gateway also allows the Vite
# origin http://localhost:5173 (the browser hits Vite directly, /api is
# proxied to the Gateway). Never used outside development.
COMPOSE_DEV := $(COMPOSE) -f infra/compose.dev.yml
# HTTPS/LAN edge (step H, ADR 0016): Caddy (profile `https`) in front of the
# gateway and S3; only Caddy's ports are published, on $(BIND_ADDR) (default
# 127.0.0.1). The gateway/S3 keep their loopback-only ports.
BIND_ADDR ?= 127.0.0.1
COMPOSE_HTTPS := $(COMPOSE) -f infra/compose.https.yml --profile https
# Auth integration test stand (step 4.1, ADR 0018 — compose-stand strategy):
# a throwaway dedicated Postgres + the .NET test suite (xUnit +
# WebApplicationFactory) on a private network. The stand is removed after the
# run (volumes included), even when a test fails — no leftover containers,
# networks or volumes. Never part of the main/dev/prod stacks.
AUTH_TEST_PROJECT ?= 3dpaint-auth-test
COMPOSE_AUTH_TEST := docker compose -p $(AUTH_TEST_PROJECT) -f infra/compose.auth-test.yml
AUTH_TEST_DOWN := $(COMPOSE_AUTH_TEST) down --volumes --remove-orphans
# Models integration test stand (step 4.3a, ADR 0018): a throwaway
# dedicated Postgres + SeaweedFS + the .NET test suite (xUnit +
# WebApplicationFactory) on a private network. The JWKS endpoint is served
# in-process by the suite itself, so the Auth service is not in the stand.
# Removed after the run (volumes included), even when a test fails.
MODELS_TEST_PROJECT ?= 3dpaint-models-test
COMPOSE_MODELS_TEST := docker compose -p $(MODELS_TEST_PROJECT) -f infra/compose.models-test.yml
MODELS_TEST_DOWN := $(COMPOSE_MODELS_TEST) down --volumes --remove-orphans
MODELS_CSPROJ := services/models/ThreePaint.Models.csproj
# All .NET services target .NET 10 (LTS) — step 5.0 moved the Models service
# (the former monolith) to .NET 10, so a single SDK image serves every
# in-container build (ADR 0012, ADR 0019).
DOTNET_SDK_IMG := mcr.microsoft.com/dotnet/sdk:10.0

# E2E stand (step 3c.2): a throwaway stack in its own compose project, on
# its own ports, with a raised auth rate limit (100/min). The main stack and
# the production defaults are never touched; the stand (volumes included) is
# removed after the run, even when the tests fail.
E2E_PROJECT ?= 3dpaint-e2e
E2E_PORT ?= 18090
E2E_S3_PORT ?= 19000
E2E_FILER_PORT ?= 18888
# The /16 the stand's app-network lives in (APP_NETWORK_SUBNET/IP_RANGE,
# APP_NETWORK_CADDY_IP for the https profile). Kept as one number so a second
# checkout can pick 172.32/172.33/172.35 next to the main stack (172.28) and
# the developer's stands (172.29-172.31).
E2E_SUBNET ?= 172.29
# Dev-only loopback ports of the Models/Auth OpenAPI documents in the stand
# (compose.override.yml; npm run gen:api is pointed at the dev stack, not the
# stand, so these only have to be free).
E2E_WEB_DEV_PORT ?= 18098
E2E_AUTH_DEV_PORT ?= 18099
# The Models service is exposed directly on this port (compose.e2e.yml) so the
# upload-limit test can verify it enforces MAX_UPLOAD_BYTES without the
# Gateway. The stand runs with a small upload limit (32 MiB) so the
# over-limit test files stay a few tens of MB.
E2E_MODELS_PORT ?= 18081
# The RabbitMQ management UI is published on loopback in the dev override
# (127.0.0.1:15672). The e2e stand runs ALONGSIDE the dev stack, so it needs
# its own port — otherwise `make e2e` dies with "port is already allocated".
E2E_RABBITMQ_MGMT_PORT ?= 15673
# ...and the https / short stands need their own ones as well (all of them run
# next to the dev stack, which owns 15672).
E2E_HTTPS_RABBITMQ_MGMT_PORT ?= 15674
E2E_SHORT_RABBITMQ_MGMT_PORT ?= 15675
E2E_MAX_UPLOAD_BYTES := 33554432
# Environment variables are prepended to the compose command: they take
# precedence over infra/.env and apply only to this stand. The S3 filer UI
# port (a dev convenience) gets its own published port so the stand can run
# alongside the main stack.
# The Gateway rate-limit window is ONE sliding window per client shared by
# login/register/refresh (ADR 0011 §6.3: the path only picks the limit).
# The suite fires ~160 auth requests per run (SPA auto-refresh on every
# unauthenticated page load + ~66 logins/registers), so both limits must
# exceed that total, not just the per-path share. Same values as the
# e2e-https stand (TD-38, 5.4b).
COMPOSE_E2E := WEB_PORT=$(E2E_PORT) S3_PUBLIC_PORT=$(E2E_S3_PORT) \
    S3_FILER_PORT=$(E2E_FILER_PORT) \
    RATE_LIMIT_REQUESTS_PER_MINUTE=1000 \
    RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE=1000 \
    MAX_UPLOAD_BYTES=$(E2E_MAX_UPLOAD_BYTES) \
    MODELS_PENDING_QUOTA=3 \
    APP_NETWORK_SUBNET=$(E2E_SUBNET).0.0/16 APP_NETWORK_IP_RANGE=$(E2E_SUBNET).0.0/25 \
    APP_NETWORK_CADDY_IP=$(E2E_SUBNET).0.250 \
    WEB_DEV_PORT=$(E2E_WEB_DEV_PORT) AUTH_DEV_PORT=$(E2E_AUTH_DEV_PORT) \
    RABBITMQ_MGMT_PORT=$(E2E_RABBITMQ_MGMT_PORT) \
    docker compose -p $(E2E_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml
E2E_DOWN_TIMEOUT ?= 5
E2E_DOWN := docker compose -p $(E2E_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml down --volumes --remove-orphans --timeout $(E2E_DOWN_TIMEOUT)
# Extra flags for the stand's image build (`up -d --build $(E2E_BUILD_ARGS)`).
# Used by the cold-cache timing run of scripts/verify.sh (--no-cache).
E2E_BUILD_ARGS ?=
# Playwright reporters of the stand runs. The JSON report lands in .tmp/ and
# feeds the slowest-spec/test table of .tmp/verify-timing.txt; the human
# output stays the `list` reporter.
E2E_REPORTER ?= list
# Extra Playwright arguments for the stand runs (e.g. a single spec while
# debugging: E2E_ARGS='e2e/upload.spec.ts -g "uploads a valid GLB"').
E2E_ARGS ?=
E2E_JSON_REPORT ?= $(CURDIR)/.tmp/pw-http.json

# Short-token e2e stand (step 4.3b): the same throwaway stack, but Auth
# issues 5-second access tokens (AUTH_JWT_EXPIRY_SECONDS=5) and the Models
# validates with a zero clock skew (JWT_CLOCK_SKEW_SECONDS=0), so the
# SPA's refresh-on-401 flow is exercised for real. Own project and ports so
# it can run alongside `make e2e`. Only the short-token spec runs there
# (playwright.short.config.ts).
E2E_SHORT_PORT ?= 18092
E2E_SHORT_S3_PORT ?= 19002
E2E_SHORT_FILER_PORT ?= 18890
E2E_SHORT_MODELS_PORT ?= 18084
E2E_SHORT_PROJECT ?= 3dpaint-e2e-short
E2E_SHORT_SUBNET ?= 172.31
COMPOSE_E2E_SHORT := WEB_PORT=$(E2E_SHORT_PORT) S3_PUBLIC_PORT=$(E2E_SHORT_S3_PORT) \
    S3_FILER_PORT=$(E2E_SHORT_FILER_PORT) \
    RATE_LIMIT_REQUESTS_PER_MINUTE=100 MAX_UPLOAD_BYTES=$(E2E_MAX_UPLOAD_BYTES) \
    APP_NETWORK_SUBNET=$(E2E_SHORT_SUBNET).0.0/16 APP_NETWORK_IP_RANGE=$(E2E_SHORT_SUBNET).0.0/25 \
    APP_NETWORK_CADDY_IP=$(E2E_SHORT_SUBNET).0.250 \
    WEB_DEV_PORT=18102 AUTH_DEV_PORT=18103 \
    AUTH_JWT_EXPIRY_SECONDS=5 JWT_CLOCK_SKEW_SECONDS=0 MODELS_PENDING_QUOTA=3 \
    RABBITMQ_MGMT_PORT=$(E2E_SHORT_RABBITMQ_MGMT_PORT) \
    E2E_MODELS_PORT=$(E2E_SHORT_MODELS_PORT) \
    docker compose -p $(E2E_SHORT_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml
E2E_SHORT_DOWN := docker compose -p $(E2E_SHORT_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml down --volumes --remove-orphans --timeout $(E2E_DOWN_TIMEOUT)

# HTTPS E2E stand (step H): the same stand, but the browser talks to
# Caddy (internal CA) over https: the site on E2E_HTTPS_PORT and the S3
# presigned endpoint on E2E_S3_HTTPS_PORT (both via Caddy, own project and
# ports so the stand can run alongside `make e2e`). Chromium trusts Caddy's
# root CA via --ignore-certificate-errors-spki-list (the SHA-256 of its
# SPKI, extracted from the caddy container after the first TLS handshake —
# see E2E_CUSTOM_CA in frontend/playwright.config.ts).
E2E_HTTPS_PROJECT ?= 3dpaint-e2e-https
E2E_HTTPS_SUBNET ?= 172.30
E2E_HTTPS_PORT ?= 18443
E2E_S3_HTTPS_PORT ?= 19443
E2E_HTTPS_MODELS_PORT ?= 18083
# Published ports of the stand behind Caddy (the gateway/S3 ones are loopback
# only in this profile, see compose.https.yml).
E2E_HTTPS_HTTP_PORT ?= 18082
E2E_HTTPS_WEB_PORT ?= 18091
E2E_HTTPS_S3_PUBLIC_PORT ?= 19001
E2E_HTTPS_FILER_PORT ?= 18899
# Dev-only OpenAPI loopback ports (compose.override.yml, unused by the run).
E2E_HTTPS_WEB_DEV_PORT ?= 18100
E2E_HTTPS_AUTH_DEV_PORT ?= 18101
E2E_HTTPS_BUILD_ARGS ?=
# The https stand runs the TLS-specific subset only (@https in the test titles):
# everything else in the suite is protocol-independent and runs in full on the
# plain http stand. What @https covers (see README, «Проверки»): the auth cycle
# through the edge (cookies/refresh), the presigned browser PUT to the https S3
# endpoint (CORS/Origin), the viewer over TLS (draco decoders from the site
# origin, no mixed content), paint + save + download of the rebuilt GLB, the
# root redirect with the non-standard port, and the absence of HSTS in lan mode.
# Empty E2E_HTTPS_GREP runs the whole suite on https again (paranoid mode).
E2E_HTTPS_GREP ?= @https
PLAYWRIGHT_HTTPS_JSON_REPORT ?= $(CURDIR)/.tmp/pw-https.json
# Origins are localhost only (no 127.0.0.1): in lan mode Caddy's internal
# cert covers the SNI host MAIN_HOST, so a browser on 127.0.0.1 would fail
# the TLS handshake.
# TD-38: the in-memory rate-limit counters (TD-25) survive across runs on
# the same stand; a second run on the shared stand would get 429s. The
# https stand raises both limits to 1000/min (the suite does far fewer
# auth POSTs than that), so back-to-back runs stay green. (The comment
# must stay OUTSIDE the backslash chain below: a "#" line inside it would
# swallow the continuation and truncate the variable.)
COMPOSE_E2E_HTTPS := \
    BIND_ADDR=127.0.0.1 \
    HTTP_PORT=$(E2E_HTTPS_HTTP_PORT) HTTPS_PORT=$(E2E_HTTPS_PORT) S3_HTTPS_PORT=$(E2E_S3_HTTPS_PORT) \
    MAIN_HOST=localhost S3_HOST=localhost TLS_MODE=lan \
    PUBLIC_ORIGIN=https://localhost:$(E2E_HTTPS_PORT) \
    PUBLIC_S3_ENDPOINT=https://localhost:$(E2E_S3_HTTPS_PORT) \
    S3_CORS_ORIGINS=https://localhost:$(E2E_HTTPS_PORT) \
    WEB_PORT=$(E2E_HTTPS_WEB_PORT) S3_PUBLIC_PORT=$(E2E_HTTPS_S3_PUBLIC_PORT) \
    S3_FILER_PORT=$(E2E_HTTPS_FILER_PORT) \
    WEB_DEV_PORT=$(E2E_HTTPS_WEB_DEV_PORT) AUTH_DEV_PORT=$(E2E_HTTPS_AUTH_DEV_PORT) \
    E2E_MODELS_PORT=$(E2E_HTTPS_MODELS_PORT) \
    RATE_LIMIT_REQUESTS_PER_MINUTE=1000 RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE=1000 \
    MAX_UPLOAD_BYTES=$(E2E_MAX_UPLOAD_BYTES) \
    MODELS_PENDING_QUOTA=3 \
    APP_NETWORK_SUBNET=$(E2E_HTTPS_SUBNET).0.0/16 APP_NETWORK_IP_RANGE=$(E2E_HTTPS_SUBNET).0.0/25 APP_NETWORK_CADDY_IP=$(E2E_HTTPS_SUBNET).0.250 \
    RABBITMQ_MGMT_PORT=$(E2E_HTTPS_RABBITMQ_MGMT_PORT) \
    docker compose -p $(E2E_HTTPS_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml -f infra/compose.https.yml --profile https
E2E_HTTPS_DOWN := docker compose -p $(E2E_HTTPS_PROJECT) $(COMPOSE_FILES) -f infra/compose.e2e.yml -f infra/compose.https.yml --profile https down --volumes --remove-orphans --timeout $(E2E_DOWN_TIMEOUT)

.PHONY: up up-dev down logs build migrate-models-full warm-nuget test test-auth test-models test-processing e2e e2e-short e2e-https screenshots up-https down-https check-prod queues audit-storage acceptance reanalyze-models reanalyze-models-full

up: ## Build (if needed) and start the full stack
	$(COMPOSE) up -d --build

up-dev: ## Start the stack with the Vite dev server (HMR) for frontend work
	COMPOSE_PROFILES=dev FRONTEND_UPSTREAM=http://frontend-dev:5173 $(COMPOSE_DEV) up -d --build

# COMPOSE_PROFILES=dev so that profile-gated services (frontend-dev) are
# included in the configuration and actually removed; without it `down`
# leaves the Vite dev container running (and it writes root-owned files into
# frontend/ through the volume mount).
down: ## Stop the stack
	COMPOSE_PROFILES=dev $(COMPOSE) down

logs: ## Tail stack logs
	$(COMPOSE) logs -f

build: ## Build stack images
	$(COMPOSE) build

# Explicit FULL-chain Models migration (step 4.3c.2b, ADR 0018 §16):
# a plain `make up` pins models-migrate to the migration BEFORE the
# irreversible Users/Persons drop (safety pin in infra/compose.yml), so this
# target is the only way the drop gets applied. One-shot: it runs the
# migration container and leaves the rest of the stack untouched.
migrate-models-full: ## Apply the FULL Models migration chain (explicit; irreversible after 4.3c.2b)
	MODELS_MIGRATE_TARGET=full $(COMPOSE) run --rm models-migrate
	@echo "Full Models migration chain applied (MODELS_MIGRATE_TARGET=full)."

# Explicit cache warm-up (TD-51): fills the shared NuGet volume for every .NET
# project used by the test stands, so a later build/test needs no network at
# all. It is a deliberate command, never a side effect of a test run: when
# api.nuget.org is unreachable the tests must fail loudly instead of silently
# "warming" nothing.
warm-nuget: ## Pre-fill the shared NuGet cache for every .NET project (needs network once)
	@echo "Restoring .NET packages into the shared models-test-nuget-cache volume..."
	@for dir in services/models services/models/tests services/gateway services/gateway/tests services/auth services/auth/tests; do \
		echo "  -> $$dir"; \
		docker run --rm -v "$(CURDIR):/work" -v models-test-nuget-cache:/root/.nuget/packages \
			-w /work/$$dir $(DOTNET_SDK_IMG) dotnet restore --nologo || exit 1; \
	done
	@echo "NuGet cache warmed: models-test-nuget-cache"

# The standalone `dotnet build` of services/models that used to run first is
# gone: the Models test stand (`test-models`) builds the very same project graph
# in Release, which subsumes the Debug build (~18 s per run). The gateway test
# project is built by `dotnet test` itself.
test: ## Run the Models + gateway test suites (in containers; host SDK not required)
	$(call timeit,$(MAKE) test-models,dotnet:test-models)
	$(call timeit,docker run --rm -v "$(CURDIR):/work" -v models-test-nuget-cache:/root/.nuget/packages -w /work/services/gateway/tests $(DOTNET_SDK_IMG) dotnet test,dotnet:test-gateway)

test-models: ## Run the Models integration tests (throwaway Postgres+S3 stand, ADR 0018)
	-@$(MODELS_TEST_DOWN) >/dev/null 2>&1
	@# Shared NuGet cache, external to the throwaway stand (TD-51): created here
	@# so a fresh checkout works and `down -v` cannot delete it.
	@docker volume create models-test-nuget-cache >/dev/null
	@echo "Running the Models integration tests (Postgres+S3 stand)..."
	@status=0; \
	$(COMPOSE_MODELS_TEST) up --abort-on-container-exit --exit-code-from models-test || status=$$?; \
	$(MODELS_TEST_DOWN); \
	exit $$status

queues: ## Dev-only: queue + DLQ depth via the RabbitMQ management API (no ports in prod)
	@bash tools/queues.sh

reanalyze-models: ## Quiet UV-only re-analysis for Ready models (step 6.5c-3a; no S3 writes/status change)
	$(COMPOSE) run --rm -e REANALYZE_MODELS_ON_START=true models

reanalyze-models-full: ## Full re-processing for Ready models (painted ones rebuild from latest Applied version)
	$(COMPOSE) run --rm -e REANALYZE_MODELS_ON_START=true -e REANALYZE_MODELS_MODE=full models

audit-storage: ## Report-only S3 <-> DB audit (orphaned/missing objects, deletes nothing)
	@cd $(CURDIR) && uv run --project services/processing --with boto3 python tools/audit_storage.py

acceptance: ## Phase 6 acceptance on a throwaway stand (fresh volumes, compact PASS/FAIL)
	@bash tools/acceptance.sh

test-processing: ## Run the Python Processing service lint + pytest suite (syncs the three.js assets first)
	cd services/processing && node scripts/sync-three-assets.mjs
	cd services/processing && uv sync --frozen && uv run ruff check . && uv run pytest -q

test-auth: ## Run the Auth service integration tests (throwaway Postgres stand, ADR 0018)
	-@$(AUTH_TEST_DOWN) >/dev/null 2>&1
	@# The stand mounts the SHARED NuGet volume (TD-51): the auth stand used to
	@# own a throwaway one that was deleted with the stand on every run, so every
	@# run re-downloaded its packages. External => `down -v` never deletes it.
	@docker volume create models-test-nuget-cache >/dev/null
	@echo "Running the Auth integration tests (Postgres stand)..."
	@status=0; \
	$(COMPOSE_AUTH_TEST) up --abort-on-container-exit --exit-code-from auth-test || status=$$?; \
	$(AUTH_TEST_DOWN); \
	exit $$status

up-https: ## Start the stack with the Caddy TLS edge (https profile, ADR 0016)
	$(COMPOSE_HTTPS) up -d --build

down-https: ## Stop the HTTPS stack (the profile must be on: caddy otherwise is not in the config)
	$(COMPOSE_HTTPS) down

# Production profile validation (step 3d.0, smoke suite): resolves
# infra/compose.yml + infra/compose.https.yml (profile https) and asserts that
# only Caddy is published on the external address, the Models service publishes no
# ports, and no dev/localhost origins leak. Pass CHECK_PROD_ARGS to model a
# specific deployment, e.g.
#   make check-prod CHECK_PROD_ARGS="--bind 192.168.1.100 --origin https://3dpaint.example.com --s3-origin https://3dpaint.example.com --tls prod"
CHECK_PROD_ARGS ?= --tls prod
check-prod: ## Validate the production compose profile (ports + origins)
	./infra/check-prod-stack.sh $(CHECK_PROD_ARGS)

e2e: ## Run Playwright against a throwaway stack (own ports, raised rate limit)
	-@$(E2E_DOWN) >/dev/null 2>&1
	@mkdir -p .tmp
	@echo "Starting the e2e stand (gateway http://localhost:$(E2E_PORT), S3 http://localhost:$(E2E_S3_PORT))..."
	@# A cold-cache measurement needs `build --no-cache` first: `up --build` has no
	@# such flag. With E2E_BUILD_ARGS empty this block is a no-op.
	@if [ -n "$(E2E_BUILD_ARGS)" ]; then \
		__t=$$(date +%s); $(COMPOSE_E2E) build $(E2E_BUILD_ARGS) || exit 1; \
		echo "[MAKE-TIME] e2e:stand-build-cold $$(( $$(date +%s) - __t ))s"; \
	fi
	@__t=$$(date +%s); $(COMPOSE_E2E) up -d --build; __rc=$$?; \
		echo "[MAKE-TIME] e2e:stand-build-up $$(( $$(date +%s) - __t ))s"; exit $$__rc
	@echo "Waiting for the e2e stack to become ready..."
	@__t=$$(date +%s); ready=0; \
	for i in $$(seq 1 120); do \
		if curl -fsS http://127.0.0.1:$(E2E_PORT)/health/ready >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 2; \
	done; \
	echo "[MAKE-TIME] e2e:stand-ready $$(( $$(date +%s) - __t ))s"; \
	if [ "$$ready" != "1" ]; then \
		echo "error: e2e stand did not become ready in time" >&2; \
		exit 1; \
	fi
	@__t=$$(date +%s); status=0; \
	(cd frontend && E2E_BASE_URL=http://localhost:$(E2E_PORT) S3_FILER_PORT=$(E2E_S3_PORT) E2E_MODELS_URL=http://127.0.0.1:$(E2E_MODELS_PORT) \
		E2E_COMPOSE_PROJECT=$(E2E_PROJECT) \
		PLAYWRIGHT_JSON_OUTPUT_FILE=$(E2E_JSON_REPORT) npx playwright test $(E2E_ARGS) --reporter=$(E2E_REPORTER),json) || status=$$?; \
	echo "[MAKE-TIME] e2e:playwright $$(( $$(date +%s) - __t ))s"; \
	__t=$$(date +%s); $(E2E_DOWN); echo "[MAKE-TIME] e2e:stand-down $$(( $$(date +%s) - __t ))s"; \
	exit $$status

# Regenerates the canonical design screenshots in docs/screenshots/ (the only
# command allowed to write there; regular e2e runs leave them untouched —
# see frontend/e2e/design-screenshots.spec.ts). Requires a stand, like e2e.
screenshots: ## Regenerate the canonical docs/screenshots/*.png (explicit command)
	-@$(E2E_DOWN) >/dev/null 2>&1
	@echo "Starting the e2e stand for the screenshot regeneration..."
	@$(COMPOSE_E2E) up -d --build
	@echo "Waiting for the e2e stack to become ready..."
	@ready=0; \
	for i in $$(seq 1 120); do \
		if curl -fsS http://127.0.0.1:$(E2E_PORT)/health/ready >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 2; \
	done; \
	if [ "$$ready" != "1" ]; then \
		echo "error: e2e stand did not become ready in time" >&2; \
		exit 1; \
	fi
	@status=0; \
	(cd frontend && E2E_BASE_URL=http://localhost:$(E2E_PORT) S3_FILER_PORT=$(E2E_S3_PORT) E2E_MODELS_URL=http://127.0.0.1:$(E2E_MODELS_PORT) E2E_COMPOSE_PROJECT=$(E2E_PROJECT) E2E_WRITE_SCREENSHOTS=1 npx playwright test e2e/design-screenshots.spec.ts e2e/design-screenshots-3c7b2a.spec.ts e2e/design-screenshots-paint.spec.ts) || status=$$?; \
	$(E2E_DOWN); \
	exit $$status

e2e-short: ## Run the short-token spec against a throwaway stand (5s access tokens, zero clock skew)
	-@$(E2E_SHORT_DOWN) >/dev/null 2>&1
	@echo "Starting the short-token e2e stand (gateway http://localhost:$(E2E_SHORT_PORT))..."
	@__t=$$(date +%s); $(COMPOSE_E2E_SHORT) up -d --build $(E2E_BUILD_ARGS); __rc=$$?; \
		echo "[MAKE-TIME] e2e-short:stand-build-up $$(( $$(date +%s) - __t ))s"; exit $$__rc
	@echo "Waiting for the short-token e2e stand to become ready..."
	@ready=0; \
	for i in $$(seq 1 120); do \
		if curl -fsS http://127.0.0.1:$(E2E_SHORT_PORT)/health/ready >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 2; \
	done; \
	if [ "$$ready" != "1" ]; then \
		echo "error: short-token e2e stand did not become ready in time" >&2; \
		exit 1; \
	fi
	@status=0; \
	(cd frontend && E2E_BASE_URL=http://localhost:$(E2E_SHORT_PORT) npx playwright test -c playwright.short.config.ts) || status=$$?; \
	$(E2E_SHORT_DOWN); \
	exit $$status

e2e-https: ## Run the @https subset against the HTTPS stand (Caddy, internal CA; E2E_HTTPS_GREP= runs everything)
	-@$(E2E_HTTPS_DOWN) >/dev/null 2>&1
	@echo "Starting the https e2e stand (site https://localhost:$(E2E_HTTPS_PORT), S3 https://localhost:$(E2E_S3_HTTPS_PORT))..."
	@if [ -n "$(E2E_HTTPS_BUILD_ARGS)" ]; then \
		__t=$$(date +%s); $(COMPOSE_E2E_HTTPS) build $(E2E_HTTPS_BUILD_ARGS) || exit 1; \
		echo "[MAKE-TIME] e2e-https:stand-build-cold $$(( $$(date +%s) - __t ))s"; \
	fi
	@__t=$$(date +%s); $(COMPOSE_E2E_HTTPS) up -d --build; __rc=$$?; \
		echo "[MAKE-TIME] e2e-https:stand-build-up $$(( $$(date +%s) - __t ))s"; exit $$__rc
	@echo "Waiting for the https e2e stack to become ready..."
	@mkdir -p .tmp
	# SNI must be the cert hostname (localhost): in lan mode the internal cert
	# covers only MAIN_HOST, so https://127.0.0.1 fails the TLS handshake.
	@__t=$$(date +%s); ready=0; \
	for i in $$(seq 1 120); do \
		if curl -fsSk https://localhost:$(E2E_HTTPS_PORT)/health/ready >/dev/null 2>&1; then ready=1; break; fi; \
		sleep 2; \
	done; \
	echo "[MAKE-TIME] e2e-https:stand-ready $$(( $$(date +%s) - __t ))s"; \
	if [ "$$ready" != "1" ]; then \
		echo "error: https e2e stand did not become ready in time" >&2; \
		$(E2E_HTTPS_DOWN); \
		exit 1; \
	fi
	# The internal CA materializes after the first TLS handshake (the curl
	# above); Chromium then trusts exactly these certs (SPKI list,
	# playwright.config.ts). Caddy's internal PKI is a root -> intermediate
	# -> leaf chain and it presents only [leaf, intermediate], so the SPKI
	# list needs the intermediate (the root is never presented); Node-side
	# requests (APIRequestContext) do not see Chromium's spki-list flag, so
	# they get the root via NODE_EXTRA_CA_CERTS. Keep the whole block below
	# on one continuation chain with NO shell comments inside: a "#" line
	# swallows the newline and breaks the chain (variables ca/status are
	# lost across separate shell invocations).
	# TD-38: the redirect chains behind Caddy/TLS can exceed the default
	# 5 s expect timeout under host load; the https stand passes
	# E2E_EXPECT_TIMEOUT_MS=15000 (playwright.config.ts reads it).
	@__t=$$(date +%s); ca=$$(mktemp -d); \
	$(COMPOSE_E2E_HTTPS) cp caddy:/data/caddy/pki/authorities/local/root.crt $$ca/caddy-root.crt; \
	$(COMPOSE_E2E_HTTPS) cp caddy:/data/caddy/pki/authorities/local/intermediate.crt $$ca/caddy-intermediate.crt; \
	status=0; \
	(cd frontend && E2E_BASE_URL=https://localhost:$(E2E_HTTPS_PORT) \
		E2E_MODELS_URL=http://127.0.0.1:$(E2E_HTTPS_MODELS_PORT) \
		E2E_S3_HTTPS_URL=https://localhost:$(E2E_S3_HTTPS_PORT) \
		E2E_COMPOSE_PROJECT=$(E2E_HTTPS_PROJECT) \
		E2E_CUSTOM_CA=$$ca/caddy-root.crt,$$ca/caddy-intermediate.crt \
		E2E_EXPECT_TIMEOUT_MS=15000 \
		PLAYWRIGHT_JSON_OUTPUT_FILE=$(PLAYWRIGHT_HTTPS_JSON_REPORT) \
		NODE_EXTRA_CA_CERTS=$$ca/caddy-root.crt npx playwright test $(E2E_ARGS) $(if $(E2E_HTTPS_GREP),--grep '$(E2E_HTTPS_GREP)') --reporter=$(E2E_REPORTER),json) || status=$$?; \
	echo "[MAKE-TIME] e2e-https:playwright $$(( $$(date +%s) - __t ))s"; \
	rm -rf $$ca; \
	__t=$$(date +%s); $(E2E_HTTPS_DOWN); echo "[MAKE-TIME] e2e-https:stand-down $$(( $$(date +%s) - __t ))s"; \
	exit $$status

# Verification targets (AGENTS.md §11, README «Проверки»). All of them print a
# compact PASS/FAIL summary plus a per-stage timing table (.tmp/verify-timing.txt);
# VERIFY_ARGS=--no-cache forces a real run instead of the tree-hash short-circuit.
verify: ## Fast verification (frontend + processing + .NET tests + clean tree); compact output, log in .tmp/
	@bash scripts/verify.sh fast $(VERIFY_ARGS)

verify-changed: ## Verification of the changed paths only (+ e2e smoke); INTERMEDIATE check, not a merge gate
	@bash scripts/verify.sh changed $(VERIFY_ARGS)

verify-full: ## verify + Auth tests + e2e (http) + e2e-https (@https subset) + check-prod; the merge gate
	@bash scripts/verify.sh full $(VERIFY_ARGS)

.PHONY: verify verify-changed verify-full
