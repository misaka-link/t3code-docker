<div align="center">

# T3 Code Docker

[简体中文](../README.md) · **English** · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

Turnkey production Docker suite for official [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code)<br>
1:1 T3-styled Web Admin Security Gateway · Zero-Patch Hot Updates · T3 Connect Control · On-Demand VNC Desktop, up in one command.

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#image-variants)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

Built with **100% TypeScript (`strict: true`) + Fastify + React 19 + Tailwind CSS v4** ｜ Zero Monkey-Patching of Official Releases

**[Core Capabilities](#core-capabilities)** · **[Image Variants](#image-variants)** · **[Quick Start](#quick-start)** · **[Environment Variables](#environment-variables)** · **[Advanced Deployment](#advanced-deployment)** · **[Local Development](#local-development)**

<sub>[Official T3 Code Repo](https://github.com/pingdotgg/t3code) · [Official Releases](https://github.com/pingdotgg/t3code/releases) · [Suite Releases](https://github.com/misaka-link/t3code-docker/releases) · [Architecture Spec](../docs/ARCHITECTURE.md)</sub>

</div>

## Core Capabilities

| | |
|---|---|
| **1:1 T3-Styled Web Admin** | Matches official T3 Code aesthetics on a single port (`:3080`) serving WebUI (`/`), Admin Console (`/admin`), and VNC Desktop (`/vnc`) with **2 GiB direct/Tailscale file attachment proxy support** (Docker bridge `X-Forwarded-For` normalization & `95s` keep-alive), hot-reloadable paths, bilingual UI (`zh-CN` / `en-US`), and Light/Dark/System themes |
| **Security Gate & Zero-Duplicate Pairing** | First-boot setup wizard (`scrypt` hashing + IP rate limiting); `T3AuthBridge` checks native `t3_session_*` cookies with Singleflight locks so signing in once enters WebUI seamlessly without accumulating zombie sessions; Console adds **active session idle duration & device metadata tracking**, **multi-select bulk revoke**, **one-click idle session pruning**, and configurable **auto-prune** (`SESSION_AUTO_PRUNE_DAYS`, default off, runs every 6h while preserving online sessions, T3 Connect devices & VNC Desktop) |
| **Native Client Passthrough & IP Firewall** | Opt-in **T3 Native Client & Linked Environment Direct Passthrough** (`ALLOW_NATIVE_CLIENT_PASSTHROUGH`, default `false`) unlocks direct LAN / Tailscale / trusted HTTPS connections from T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes`, and Linked Environments (`Peer Links`) across HTTP APIs & WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) with cross-origin cookie-stripping CSWSH defense while keeping `adminPath`, `vncPath`, and `/_t3gw/*` strictly behind gateway password auth; paired with **Unified Real Client IP Resolution** (`TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES` with right-to-left hop peeling, trusted-peer anti-spoofing, and live detected-IP diagnostics in the Console) and **Gateway IP Allowlist & Denylist** (`IP_ACCESS_ENABLED`, `IP_WHITELIST_SCOPE`, `IP_ALLOWLIST`, `IP_DENYLIST` supporting IPv4/IPv6/CIDR across HTTP & WebSockets, deny-first evaluation, server-side self-lockout prevention `SELF_LOCKOUT_PREVENTED`, loopback safeguard, and `IP_ACCESS_ENABLED=false` emergency recovery override) |
| **Zero-Patch Hot & Linked Updates** | Full upstream **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, `waitsForMigrations: true` large-DB & safe-rollback preflight compatibility `#59972` / `#60715` (compatible through `v0.1.19-nightly`), and `migrating` heartbeats for >30m SQLite upgrades) for one-click **Update everything** from Desktop/Mobile clients (background zero-downtime `.deb` pre-staging for upstream `stageLatest()` + VNC Desktop sync on `:latest`, zero-downtime online SQLite trial pre-backup before stopping the server `#60023` / `#63498` / `#63687` with `node:sqlite` exclusive-lock / WAL folding, post-commit discard `#54316` & `.retained`-preserving atomic rollback restore), live SSE streaming task logs (`TaskDrawer`), pre-switch confirmation dialog (default no backup, selectable `none` / `config` / `full`), persistent linked self-update snapshot policy (`LINKED_UPDATE_SNAPSHOT_MODE`, default `none`), configurable **Max Retained Versions** (`MAX_RETAINED_VERSIONS`, default `3`, `0` = unlimited, auto-pruning oldest inactive slots), and one-click **Clean Inactive Versions** |
| **T3 Connect Visual Control** | Zero-sign-in email host enrollment (`t3 connect --for <email>`) & headless Device-Code modal, `/admin` **External Agent Remote MCP (`t3 mcp url`)** card with one-click Claude Code / Codex OAuth 2.1 commands & direct passthrough gate (`/connect-agent` approval stays gateway-protected), credential-preserving tunnel toggle, live reachability/protocol (`QUIC` / `HTTP2`) diagnostics, Live Activities toggle, and device approvals |
| **On-Demand Hibernating VNC Desktop** | `:latest` hibernates at **0 MB RAM** by default; wakes with T3 Desktop attached to the running `t3 serve` (closing desktop never interrupts agents) plus headed Chromium for `localhost` OAuth flows |
| **3-Way Browser Engine Switch** | Defaults to T3 built-in headless `preview_*` with zero overhead; switchable to lazy-waking `@t3-docker/desktop-browser-mcp` or standalone headless `@playwright/mcp` |
| **Full Dev Base & Dual Permission Modes** | Both variants share full toolchains (`build-essential`, `git`/`gh`, `Node 22`, `Python3 + uv`, `mise`, `1Password CLI`, first-class one-click **GitHub Copilot CLI** (`copilot` / `@github/copilot`) install/upgrade/probe in the Console **Agents & Toolchains** tab (aligning with upstream T3 Code `v0.1.18+`'s built-in `CopilotDriver`) plus **ACP Registry (`npx`/`uvx`/binary), Muse Code & Kiro provider detection**, `libvulkan1` local speech runtime, Noto Color Emoji, CJK & 13 UTF-8 locales incl. `sv`); defaults to dual-UID isolation and also supports [Root-Permission Compose](#root-permission-container-orchestration) |
| **Safe Snapshots & Config Sync** | Concurrent-safe online SQLite & custom **Workflows (`$T3CODE_HOME/workflows`)** backups (aggressively slimmed to exclude `server-browser/profiles`, `providers/**` caches/builtin assets/transient logs & `.system_generated` dumps, speech/ONNX models, worktrees & process ledgers, plus a **2 MiB per-file non-destructive guard** in `config` mode), Zip-Slip validation, maintenance-locked restores, and Desktop-to-Web UI preference sync (incl. `t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, and `t3code:last-invoked-script-by-project`) |
| **Storage & Disk Cleanup** | Dedicated **Storage & Disk Cleanup** tab in `/admin` scanning `/data`, `/home/coder`, `/workspace` & root volume usage plus directory breakdowns across **3 groups / 8 categories** — safe package/tool caches (`pkg_caches`, `updater_and_temp`, `codex_tmp_backups`, `old_managed_tools`), old snapshot retention (`old_snapshots`, keeping latest `2` by default), historical Antigravity `brain/*/scratch` & rotated provider/ACP logs (`antigravity_scratch`, `rotated_logs`), and opt-in V8/browser caches (`v8_browser_caches`); includes live **SSE streaming task logs (`TaskDrawer`)**, active-process blocking, symlink containment & privilege-drop safety protections, and opt-in scheduled auto-cleanup via `DISK_*` env vars |

---

## Image Variants

Both variants are built natively for `linux/amd64` + `linux/arm64` via GitHub Actions (default baked upstream T3 Code stable version **`v0.1.18`**, compatible through **`v0.1.19-nightly`**, with dynamic upstream `T3_VERSION` cache-busting that auto-refreshes the baked T3 Code seed while keeping the `base-dev` layer cache 100% intact) and share an **identical full-featured development base**, differing only in the on-demand VNC desktop and GUI apps:

| | **Full Desktop** | **Headless** |
|---|:---:|:---:|
| **Image Tag** | **`:latest`** | **`:headless`** (alias `:slim`) |
| **Best For** | Daily workstation · On-demand GUI & OAuth | Web-only / minimal disk footprint |
| **Base Image** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Full Toolchain (`gcc`/`git`/`gh`/`Node`/`uv`/`mise`/`rg`/`ffmpeg`)** | ✅ 100% Full | ✅ 100% Full |
| **Color Emoji (`Noto Color Emoji`) & CJK Fonts** | ✅ 100% Full | ✅ 100% Full |
| **T3 Built-in Headless Preview Browser (`preview_*` / `html_render`)** | ✅ | ✅ |
| **Admin Console · Hot Updates · T3 Connect · Providers · Snapshots** | ✅ | ✅ |
| **On-Demand VNC Desktop (`/vnc`) + Headed Chromium + T3 Desktop** | ✅ (0 MB RAM when idle) | — (auto-hidden in console) |
| **Architectures** | `amd64` + `arm64` | `amd64` + `arm64` |

> **Which to pick**: Use `:latest` for everyday work or localhost OAuth flows inside the container (VNC sleeps at 0 MB RAM until opened); use `:headless` (or `:slim`) if you only need WebUI and headless preview.

<details>
<summary><b>Tag Reference</b>: Floating Tags, Version Pins & Pull Commands</summary>

<br>

Registry: `ghcr.io/misaka-link/t3code-docker` ([GHCR Package](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)).

| Variant | Floating Tag | Pinned Tags | Alias | Architectures |
|---|---|---|---|---|
| Full Desktop | `:latest` | `:0.2.12` · `:v0.2.12` | — | `linux/amd64` · `linux/arm64` |
| Headless | `:headless` | `:0.2.12-headless` · `:v0.2.12-headless` | `:slim` | `linux/amd64` · `linux/arm64` |

```bash
docker pull ghcr.io/misaka-link/t3code-docker:latest
docker pull ghcr.io/misaka-link/t3code-docker:headless
```

</details>

---

## Quick Start

> [!TIP]
> Leave `AUTH_TOKEN` empty to use the first-boot setup wizard (hashes your password with `scrypt` into `/data/gateway`), or pass `AUTH_TOKEN="<strong-password>"` directly.

### Option 1: `docker compose` (Recommended)

#### Single-File Compose (Default Isolated Mode, No `.env` Needed)

Save as `docker-compose.yml` and run `docker compose up -d`:

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # Use :headless for no-GUI variant
    container_name: t3code
    hostname: t3code
    restart: unless-stopped
    init: true
    shm_size: "1gb"
    stop_grace_period: 45s
    pids_limit: 4096
    ports:
      - "3080:3080"
    environment:
      TZ: "Asia/Shanghai"
      PUID: "1000"
      PGID: "1000"
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_OVERRIDE
      - FOWNER
      - SETUID
      - SETGID
      - KILL
    volumes:
      - ./data/gateway:/data/gateway
      - ./data/t3:/data/t3
      - ./data/providers:/data/providers
      - ./data/home:/home/coder
      - ./data/snapshots:/data/snapshots
      - ./workspace:/workspace
```

> Need **Root permissions** inside the container (e.g. `apt install` or root-owned host volumes)? See **[Advanced Deployment · Root-Permission Container Orchestration](#root-permission-container-orchestration)**.

#### Clone Repository

| Compose File | Variant |
|---|---|
| [`docker-compose.yml`](../docker-compose.yml) | Full Desktop `:latest` |
| [`docker-compose.headless.yml`](../docker-compose.headless.yml) | Headless `:headless` |

```bash
git clone https://github.com/misaka-link/t3code-docker.git
cd t3code-docker
cp .env.example .env
docker compose up -d
# Or headless:
docker compose -f docker-compose.headless.yml up -d
```

### Option 2: `docker run`

```bash
docker run -d \
  --name t3code \
  --hostname t3code \
  --restart unless-stopped \
  --init \
  --shm-size 1gb \
  --stop-timeout 45 \
  -p 3080:3080 \
  -e TZ=Asia/Shanghai \
  -e PUID=1000 \
  -e PGID=1000 \
  -v "$PWD/data/gateway:/data/gateway" \
  -v "$PWD/data/t3:/data/t3" \
  -v "$PWD/data/providers:/data/providers" \
  -v "$PWD/data/home:/home/coder" \
  -v "$PWD/data/snapshots:/data/snapshots" \
  -v "$PWD/workspace:/workspace" \
  ghcr.io/misaka-link/t3code-docker:latest
```

### Access URLs

| Entrypoint | URL | Notes |
|---|---|---|
| T3 Code WebUI | `http://<host-ip>:3080/` | Official T3 Code workspace |
| Web Admin Console | `http://<host-ip>:3080/admin` | Engine status, updates, T3 Connect, Providers, Snapshots, Storage & Cleanup & Security |
| First-Boot Setup | `http://<host-ip>:3080/` or `/admin` | Shown automatically when `AUTH_TOKEN` is unset |
| On-Demand VNC Desktop | `http://<host-ip>:3080/vnc` | `:latest` only (`404` on `:headless`) |

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Unified port & bind address for WebUI, Admin, and VNC |
| `AUTH_TOKEN` | *(empty)* | Initial admin password; empty triggers setup wizard |
| `SESSION_SECRET` | *(auto-generated)* | Cookie signing secret persisted under `/data/gateway` |
| `ADMIN_PATH` | `/admin` | Admin console path (hot-editable in UI; protected by `RESERVED_ROUTE_PREFIXES` including upstream `T3 Code Wrapped` `/wrapped`) |
| `VNC_PATH` | `/vnc` | VNC desktop path (hot-editable in UI, `:latest` only) |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Display name shown in T3 Code & T3 Connect |
| `DEFAULT_LOCALE` | `zh-CN` | Initial UI locale (`zh-CN` / `en-US`) |
| `RELEASE_CHANNEL` | `stable` | Update channel (`stable` / `nightly`) |
| `RELEASE_BASE_URL` | *(empty)* | Optional custom T3 release mirror URL (also accepts `T3CODE_RELEASE_BASE_URL`; shared by Version Hub & linked `selfUpdate`) |
| `LINKED_UPDATE_SNAPSHOT_MODE` | `none` | Pre-update `/data/snapshots` archive policy for in-app linked updates: `none` (default) / `config` (lightweight) / `full` (with SQLite DB); hot-editable in console |
| `MAX_RETAINED_VERSIONS` | `3` | Maximum installed version slots retained locally (default `3`, `0` = unlimited; automatically prunes oldest inactive slots while always preserving the active version; hot-editable in console) |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(off)* | Auto-prune offline T3 client sessions idle for at least N days (`1`–`365`, `0` disables; runs every 6h and immediately when enabled or lowered while preserving online sessions, T3 Connect devices & VNC Desktop; hot-editable in console) |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(off)* | Enable periodic background disk cleanup for the 6 safe categories (package/tool caches, updater temps, Codex backups, old managed tools, expired Antigravity scratch & rotated logs; skips V8/browser caches; hot-editable in console) |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | Interval in hours between automatic disk cleanup runs (`6`–`720`; hot-editable in console) |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | Number of newest snapshots to retain when pruning old snapshots (`1`–`50` for auto-cleanup, `0`–`50` for manual runs; hot-editable in console) |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | Protect Antigravity `brain/*/scratch` directories modified within the last N days (`1`–`365`; hot-editable in console) |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | Protect provider & ACP logs modified within the last N days (`1`–`365`; hot-editable in console) |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(off)* | Also prune old snapshots beyond `DISK_SNAPSHOT_KEEP_COUNT` during scheduled auto-cleanup (hot-editable in console) |
| `VERSIONS_MIN_FREE_MB` | `1536` | Minimum free disk space required before version installs |
| `PUID` / `PGID` | `1000` / `1000` | Worker `coder` UID/GID; set to `0` / `0` for root worker mode |
| `TZ` | `Asia/Shanghai` | Container timezone |
| `T3_PREINSTALL` | `core` | First-boot Agent CLI preinstall strategy (`core` / `all` / `none`) |
| `DESKTOP_WIDTH` / `DESKTOP_HEIGHT` | `1920` / `1080` | Default VNC resolution (`:latest` only) |
| `DESKTOP_IDLE_MINUTES` | `30` | Idle auto-hibernate timeout in minutes (`0` disables) |
| `TRUST_PROXY` | `0` | Set to `1` behind Nginx / Caddy / Cloudflare Tunnel (paired with `CLIENT_IP_HEADER` & `TRUSTED_PROXIES` for real client IP resolution) |
| `PUBLIC_URL` | *(empty)* | External base URL (e.g. `https://t3.example.com`) |
| `CLIENT_IP_HEADER` | *(empty, default `auto`)* | Header mode when `TRUST_PROXY=true`: `auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`, with right-to-left hop peeling & anti-spoofing |
| `TRUSTED_PROXIES` | *(empty)* | Comma-separated trusted reverse-proxy IPs/CIDRs when `TRUST_PROXY=true` (empty defaults to loopback + RFC1918/ULA private bridges, with live detected-IP diagnostics in Console) |
| `ALLOW_PUBLIC_WEBHOOKS` | *(empty, off by default)* | Leave empty to control via Admin UI; set to `1` to force-allow `/api/hooks/:hookId/:token` (verified by T3 token) |
| `ALLOW_GUEST_SHARING` | *(empty, off by default)* | Leave empty to control via Admin UI; set to `1` to force-allow `/api/guest/*`, `/guest/*` & `/share/*` (verified by T3 share token) |
| `ALLOW_EXTERNAL_MCP` | *(empty, off by default)* | Leave empty to control via Admin UI; set to `1` to force-allow `/mcp`, `/.well-known/oauth-*` & `/oauth/mcp/*` OAuth 2.1 endpoints for external coding agents (`/connect-agent` approval stays gateway-protected) |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(empty, off by default)* | Leave empty to control via Admin UI; enables direct LAN / Tailscale / trusted HTTPS passthrough for T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` & Linked Environments (`Peer Links`) across HTTP APIs & WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) with cross-origin cookie-stripping CSWSH defense while keeping `adminPath`, `vncPath` & `/_t3gw/*` strictly gated |
| `IP_ACCESS_ENABLED` | *(empty, off by default)* | Leave empty to control via Admin UI; enables gateway IPv4/IPv6/CIDR allowlist/denylist across HTTP & WebSockets with server-side `SELF_LOCKOUT_PREVENTED` & loopback safeguard. Set explicitly to `false` as an emergency recovery override if locked out |
| `IP_WHITELIST_SCOPE` | *(empty, default `all`)* | Allowlist enforcement scope: `all` (all routes) or `passthrough` (unauthenticated passthrough routes only; denylist always applies globally) |
| `IP_ALLOWLIST` | *(empty)* | Comma-separated IPv4/IPv6/CIDR allowlist (e.g. `192.168.1.0/24,100.64.0.0/10`); leave empty to manage via Admin UI |
| `IP_DENYLIST` | *(empty)* | Comma-separated IPv4/IPv6/CIDR denylist; always evaluated before allowlist |
| `DISABLE_TELEMETRY` | `true` *(telemetry off by default)* | Disables T3 & Antigravity telemetry by default via `T3CODE_TELEMETRY_TIER=off`; leave empty to control via UI, set `0` (or enable in Admin UI) to unlock T3's native 3-tier telemetry (`Off` / `Minimal` / `Full`), or `1` to force off |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | *(empty)* | Outbound proxy injected into worker plane only |
| `NO_PROXY` | `localhost,127.0.0.1,::1` | Proxy bypass list |

See [`.env.example`](../.env.example) for the full template.

---

## Advanced Deployment

### Root-Permission Container Orchestration

By default, `t3code-docker` runs the work plane as unprivileged `PUID=1000` / `PGID=1000` with `cap_drop: [ALL]` and `no-new-privileges:true`. If you need root privileges inside the container (for `apt install`, privileged ports, or root-owned host volumes), choose either mode below:

#### Mode A: Standard Root Mode (Recommended)

Set `user: "0:0"`, `PUID: "0"`, `PGID: "0"` ([entrypoint.sh](../docker/entrypoint.sh) maps `coder` via `usermod -o` / `groupmod -o`), and **remove `security_opt`, `cap_drop`, and `cap_add`** to restore Docker's full default root capabilities:

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # Use :headless for no-GUI variant
    container_name: t3code
    hostname: t3code
    user: "0:0"
    restart: unless-stopped
    init: true
    shm_size: "1gb"
    stop_grace_period: 45s
    pids_limit: 4096
    ports:
      - "3080:3080"
    environment:
      PROXY_PORT: "3080"
      AUTH_TOKEN: ""
      ADMIN_PATH: "/admin"
      VNC_PATH: "/vnc"
      ENVIRONMENT_LABEL: "T3 Code Docker"
      DEFAULT_LOCALE: "en-US"
      RELEASE_CHANNEL: "stable"
      PUID: "0"
      PGID: "0"
      TZ: "UTC"
      T3_PREINSTALL: "core"
      DESKTOP_WIDTH: "1920"
      DESKTOP_HEIGHT: "1080"
      DESKTOP_IDLE_MINUTES: "30"
      TRUST_PROXY: "0"
      PUBLIC_URL: ""
    volumes:
      - ./data/gateway:/data/gateway
      - ./data/t3:/data/t3
      - ./data/providers:/data/providers
      - ./data/home:/home/coder
      - ./data/snapshots:/data/snapshots
      - ./workspace:/workspace
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
```

<details>
<summary><b>Equivalent <code>docker run</code> Root Command</b></summary>

```bash
docker run -d \
  --name t3code \
  --hostname t3code \
  --user 0:0 \
  --restart unless-stopped \
  --init \
  --shm-size 1gb \
  --stop-timeout 45 \
  -p 3080:3080 \
  -e TZ=UTC \
  -e PUID=0 \
  -e PGID=0 \
  -v "$PWD/data/gateway:/data/gateway" \
  -v "$PWD/data/t3:/data/t3" \
  -v "$PWD/data/providers:/data/providers" \
  -v "$PWD/data/home:/home/coder" \
  -v "$PWD/data/snapshots:/data/snapshots" \
  -v "$PWD/workspace:/workspace" \
  ghcr.io/misaka-link/t3code-docker:latest
```

</details>

#### Mode B: Privileged Root Mode (`privileged: true`)

Use only when host kernel privileges (`mount`, `iptables`, Docker-in-Docker) are required. Prefer fine-grained `cap_add` (e.g. `NET_ADMIN`, `SYS_ADMIN`) when possible:

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest
    container_name: t3code
    hostname: t3code
    user: "0:0"
    privileged: true
    restart: unless-stopped
    init: true
    shm_size: "1gb"
    stop_grace_period: 45s
    pids_limit: 4096
    ports:
      - "3080:3080"
    environment:
      TZ: "UTC"
      PUID: "0"
      PGID: "0"
    volumes:
      - ./data/gateway:/data/gateway
      - ./data/t3:/data/t3
      - ./data/providers:/data/providers
      - ./data/home:/home/coder
      - ./data/snapshots:/data/snapshots
      - ./workspace:/workspace
```

> [!WARNING]
> **Security Notes for Root Mode**:
> 1. **Gateway isolation disabled**: `/data/gateway` and `/data/snapshots` rely on `root:root (0700)` to block `coder` agents; under `PUID=0`, agents also run as UID `0` and can read gateway secrets.
> 2. **Host ownership**: Files created under `./workspace` and `./data/*` will be owned by `root:root`.
> 3. **CLI limitations**: Claude Code refuses `--dangerously-skip-permissions` when running as UID `0` (`root`).

### Reverse Proxy & Public Domain

When running behind Nginx, Caddy, or Cloudflare Tunnel, set `TRUST_PROXY=1` and `PUBLIC_URL=https://t3.example.com` (optionally tune `CLIENT_IP_HEADER` and `TRUSTED_PROXIES`), and forward `Host`, `X-Forwarded-For`, `X-Forwarded-Proto`, plus WebSocket `Upgrade` / `Connection` headers. To allow direct connections from T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes`, or Linked Environments (`Peer Links`) over LAN, Tailscale, or trusted HTTPS, enable **Native Client Passthrough** in the Admin Console (or set `ALLOW_NATIVE_CLIENT_PASSTHROUGH=1`) and optionally pair it with the gateway **IP Allowlist / Denylist** (`IP_ACCESS_ENABLED=false` provides an emergency recovery override if locked out).

### ARM64 Hosts

Both `:latest` and `:headless` publish native multi-arch (`linux/amd64` + `linux/arm64`) manifests:

```bash
docker image inspect ghcr.io/misaka-link/t3code-docker:latest -f '{{.Architecture}}'
docker run --rm ghcr.io/misaka-link/t3code-docker:latest node -p process.arch
```

---

## Local Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

See **[Architecture & Engineering Specification (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** for full design details.

---

## Acknowledgements

- [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker)
