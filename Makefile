GO := $(shell command -v go 2>/dev/null || echo $(HOME)/.goenv/shims/go)
.PHONY: build linux

build:
	npm --prefix web run build
	$(GO) build -trimpath -o bin/curio ./cmd/curio

linux:
	npm --prefix web run build
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -o bin/curio-linux-amd64 ./cmd/curio

DEPLOY := bash $(HOME)/agent-config/skills/server-operations/scripts/deploy.sh
.PHONY: deploy rollback portal nginx
deploy:
	$(DEPLOY) deploy
rollback:
	$(DEPLOY) rollback
portal:
	$(DEPLOY) portal
nginx:
	$(DEPLOY) nginx
