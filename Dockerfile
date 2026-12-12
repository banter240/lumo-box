# Lightweight Dockerfile for lumo-box (no browser dependencies)
# If needed, connects to remote browser via CDP, instead of bundling Chrome

# ============================================================================
# Base stage - minimal Node.js dependencies only
# ============================================================================
FROM node:22-alpine AS base

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY tsconfig.json ./

# ============================================================================
# Go builder stage - compile static Go binary
# ============================================================================
FROM golang:1.25-alpine AS go-builder

WORKDIR /build
# proxy.golang.org flakes in GHA with HTTP/2 INTERNAL_ERROR on zip downloads.
ENV GOPROXY=https://proxy.golang.org,direct
ENV GODEBUG=http2client=0

COPY src/auth/login/go/go.mod src/auth/login/go/go.sum ./
RUN set -eu; \
    i=1; \
    while [ "$i" -le 5 ]; do \
      echo "go mod download (attempt $i)"; \
      if go mod download; then exit 0; fi; \
      echo "go mod download failed (attempt $i), retry in 10s"; \
      i=$((i + 1)); \
      sleep 10; \
    done; \
    echo "go mod download failed after 5 attempts"; \
    exit 1

COPY src/auth/login/go ./
# CGO_ENABLED=0 produces a static binary - runs on Alpine, Debian, or native
RUN set -eu; \
    i=1; \
    while [ "$i" -le 5 ]; do \
      echo "go build (attempt $i)"; \
      if CGO_ENABLED=0 go build -o proton-auth; then exit 0; fi; \
      echo "go build failed (attempt $i), retry in 10s"; \
      i=$((i + 1)); \
      sleep 10; \
    done; \
    echo "go build failed after 5 attempts"; \
    exit 1

# ============================================================================
# Rust builder stage - compile the native tools addon (napi)
# ============================================================================
# musl-static on purpose: the final image is alpine; the addon must not drag
# in a glibc runtime. Pure-Rust dependency tree (no openssl/ring), so musl
# builds cleanly. Same retry pattern as the Go stage: crates.io flakes happen.
FROM rust:1-alpine AS rust-builder

WORKDIR /build
# musl-dev alone is NOT enough for a cdylib: linking a shared object needs a
# working cc driver. And rustup toolchains default the musl target to
# +crt-static, which makes rustc refuse cdylib outright ("target ... does not
# support these crate types" — the CI failure). Dynamic CRT is what alpine
# ships anyway, so -crt-static both unblocks the build and matches the
# runtime. Same flag cargo-c / vite+ musl CI use.
RUN apk add --no-cache musl-dev gcc
ENV RUSTFLAGS="-C target-feature=-crt-static"

COPY crates/lumo-tools-core ./crates/lumo-tools-core
COPY crates/lumo-tools-core-napi ./crates/lumo-tools-core-napi

RUN set -eu; \
    i=1; \
    while [ "$i" -le 5 ]; do \
      echo "cargo build (attempt $i)"; \
      if cargo build --release --manifest-path crates/lumo-tools-core-napi/Cargo.toml; then exit 0; fi; \
      echo "cargo build failed (attempt $i), retry in 10s"; \
      i=$((i + 1)); \
      sleep 10; \
    done; \
    echo "cargo build failed after 5 attempts"; \
    exit 1

# ============================================================================
# Builder stage - compile TypeScript
# ============================================================================
FROM base AS builder

RUN apk add --no-cache python3 py3-setuptools make g++ libc6-compat \
    cairo-dev pango-dev jpeg-dev giflib-dev librsvg-dev

# Install all dependencies (including dev dependencies for building)
RUN npm ci

# Copy source code
COPY src ./src
COPY packages ./packages
COPY scripts ./scripts

# Build TypeScript, then prune dev dependencies
RUN npm run build && npm prune --production

# ============================================================================
# Final stage
# ============================================================================
FROM base


# Copy production node_modules and compiled TypeScript from builder
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# Copy config defaults (required at runtime)
COPY config.defaults.yaml ./

# Copy Go binary from go-builder
COPY --from=go-builder /build/proton-auth ./dist/proton-auth

# Native tools addon (rust engine behind the connector registry, audit-era
# replacement of the TS connectors). Loaded at runtime from build/Release/
# relative to cwd — see src/connectors/engine.ts loadAddon().
COPY --from=rust-builder /build/crates/lumo-tools-core-napi/target/release/liblumo_tools_core_napi.so \
     ./build/Release/lumo-tools-core-napi.node

# Make lumo_box available as command
RUN npm link

# Drop root (security audit F1): the container used to run as root, making
# bash__run a root shell and putting the vault secret, docker socket and the
# bind mounts one escaped tool call away from host compromise. We only hand
# over the directories the app actually writes (BOX_HOME data files, session
# store, skill cache); dist/ and node_modules/ stay root-owned read-only.
# uid/gid 1000 == the image's `node` user == the secret ownership in
# docker-compose.yml. Bind-mounted config.yaml/sessions must be owned or
# writable by uid 1000 on the host (compose comments document this).
RUN mkdir -p sessions skill-cache \
    && chown node:node /app sessions skill-cache

USER node



# Command aliases for lumo_box subcommands auth, server, cli
#   docker compose run --rm -it lumo_box auth
#   docker compose run --rm -it lumo_box server
#   docker compose run --rm -it lumo_box cli
ENTRYPOINT ["sh", "-c", "\
  case \"$1\" in \
    auth)   shift; exec lumo_box auth \"$@\" ;; \
    server) shift; exec lumo_box server \"$@\" ;; \
    update) shift; exec lumo_box update \"$@\" ;; \
    cli)    shift; exec lumo_box \"$@\" ;; \
    '')     exec lumo_box server ;; \
    *)      exec \"$@\" ;; \
  esac", "--"]

# Expose API port. Inside the container, listen on every interface so the
# published port works (the config default is 127.0.0.1). The web UI still
# asks for the API key from anything that is not the container itself.
ENV BOX_HOST=0.0.0.0
EXPOSE 3003

CMD ["server"]
