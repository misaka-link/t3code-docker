<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · **Deutsch** · [Русский](README.ru.md) · [Português](README.pt.md)

Produktionsreife Docker-Suite für das offizielle [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code)<br>
Web-Admin-Gateway im T3-Stil · Patchfreie Hot-Updates · T3 Connect Steuerung · On-Demand VNC-Desktop mit einem Befehl.

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#image-varianten)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**[Kernfunktionen](#kernfunktionen)** · **[Image-Varianten](#image-varianten)** · **[Schnellstart](#schnellstart)** · **[Umgebungsvariablen](#umgebungsvariablen)** · **[Erweitertes Deployment](#erweitertes-deployment)** · **[Lokale Entwicklung](#lokale-entwicklung)**

<sub>[Offizielles T3 Code Repo](https://github.com/pingdotgg/t3code) · [Offizielle Releases](https://github.com/pingdotgg/t3code/releases) · [Projekt-Releases](https://github.com/misaka-link/t3code-docker/releases) · [Architektur](../docs/ARCHITECTURE.md)</sub>

</div>

## Kernfunktionen

| | |
|---|---|
| **Web-Admin im T3-Stil** | Einzelport (`:3080`) für WebUI (`/`), Admin-Konsole (`/admin`) und VNC (`/vnc`); Pfade im Betrieb änderbar, zweisprachig, Hell-/Dunkel-Theme |
| **Sicherheits-Gateway & idempotentes Pairing** | Ersteinrichtungs-Assistent (`scrypt` + IP-Rate-Limit); `T3AuthBridge` nutzt native `t3_session_*`-Cookies ohne Session-Duplikate; Konsole mit **Session-Leerlaufzeit- & Gerätemetadaten-Anzeige**, **Mehrfachauswahl-Widerruf**, **Ein-Klick-Bereinigung inaktiver Sessions** und konfigurierbarem **Auto-Prune** (`SESSION_AUTO_PRUNE_DAYS`, standardmäßig aus, alle 6 Std. unter Schutz aktiver Sessions, T3 Connect-Geräte & VNC Desktop) |
| **Native-Client-Passthrough & IP-Firewall** | Optionales **T3 Native Client & Linked Environment Passthrough** (`ALLOW_NATIVE_CLIENT_PASSTHROUGH`, Standard `false`) ermöglicht direkte LAN-/Tailscale-/HTTPS-Verbindungen von T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` und Linked Environments (`Peer Links`) über HTTP-APIs & WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) inkl. Cross-Origin-Cookie-Stripping gegen CSWSH, während `adminPath`, `vncPath` und `/_t3gw/*` strikt passwortgeschützt bleiben; ergänzt um **einheitliche Client-IP-Auflösung** (`TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES` mit Rechts-nach-Links-Hop-Peeling, Spoofing-Schutz & Live-IP-Diagnose in der Konsole) sowie **Gateway-IP-Allowlist/-Denylist** (`IP_ACCESS_ENABLED`, `IP_WHITELIST_SCOPE`, `IP_ALLOWLIST`, `IP_DENYLIST` für IPv4/IPv6/CIDR über HTTP & WebSockets, Deny-First, serverseitiger Selbstsperrschutz `SELF_LOCKOUT_PREVENTED`, Loopback-Schutz & Notfall-Override `IP_ACCESS_ENABLED=false`) |
| **Hot- & Linked-Updates (Protocol 4)** | Volle Unterstützung für **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, `waitsForMigrations: true` Preflight-Kompatibilität für große DBs & sicheres Rollback `#59972`/`#60715` (kompatibel bis `v0.1.19-nightly`) inkl. `migrating`-Heartbeats für >30 Min. SQLite-Migrationen) inkl. **Update everything** vom Client (Hintergrund-`.deb`-Pre-Staging für `stageLatest()` + VNC-Sync unter `:latest`, unterbrechungsfreies Online-SQLite-Pre-Backup vor dem Serverstopp `#60023`/`#63498`/`#63687` mit `node:sqlite` Exclusive-Lock/WAL-Faltung, Bereinigung nach Commit `#54316` & atomarem Rollback inkl. `.retained`-Sicherung), Live-SSE-Task-Logs (`TaskDrawer`), konfigurierbares **Versions-Aufbewahrungslimit** (`MAX_RETAINED_VERSIONS`, Standard `3`, `0` = unbegrenzt), **Ein-Klick-Bereinigung inaktiver Versionen** sowie `/admin`-Versionswechsel |
| **T3 Connect Steuerung** | Zero-Sign-In Host-Anfrage per E-Mail (`t3 connect --for <email>`) & Device-Code-Dialog, `/admin`-Karte für externes Agent-Remote-MCP (`t3 mcp url`, OAuth 2.1 Passthrough mit geschütztem `/connect-agent`), Tunnel-Schalter ohne Neuanmeldung, Erreichbarkeits-/Protokoll-Diagnose (`QUIC`/`HTTP2`), Live Activities & Gerätefreigabe |
| **On-Demand VNC-Desktop** | `:latest` ruht bei **0 MB RAM**; startet bei Bedarf T3 Desktop am laufenden Server plus Chromium für `localhost`-OAuth |
| **Volle Dev-Basis & optionaler Root-Modus** | Vollständige Toolchain (`build-essential`, `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, CJK/Emoji-Fonts), integrierter Ein-Klick-Install/Upgrade/Probe für **GitHub Copilot CLI** (`copilot` / `@github/copilot`, passend zum nativen `CopilotDriver` ab Upstream T3 Code `v0.1.18+`) im Tab **Agents & Toolchains**; GHCR-Images enthalten standardmäßig Upstream T3 Code **`v0.1.18`** (kompatibel bis **`v0.1.19-nightly`**) mit dynamischem CI-`T3_VERSION`-Cache-Busting bei vollem `base-dev`-Layer-Cache; Dual-UID-Isolation standardmäßig und [Root-Orchestrierung](#root-berechtigte-container-orchestrierung) optional |
| **Sichere Snapshots** | Konkurrenzsichere SQLite- & **Workflows (`$T3CODE_HOME/workflows`)**-Backups (ohne `userdata/bin`, Sprach-/ONNX-Modelle, Worktrees und Provider-Binärcaches), 2-GiB-Direktupload-Proxy, ACP-Registry-Erkennung, Zip-Slip-Schutz, gesperrte Wiederherstellung sowie Desktop-/Web-UI-Präferenz-Sync (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |
| **Speicher & Datenträgerbereinigung** | Eigener Tab **Speicher & Bereinigung** in `/admin` mit Volume-/Verzeichnisanalyse und **3 Gruppen / 8 Kategorien** (sichere Paket-/Tool-Caches, Aufbewahrung alter Snapshots, historische Antigravity-`scratch`-Ordner & rotierte Logs, optionaler V8-/Browser-Cache), Live-**SSE-Task-Logs (`TaskDrawer`)**, Schutz vor aktiven Prozessen, Symlink-Eingrenzung & Privilege-Drop-Sicherheit sowie konfigurierbarer automatischer Bereinigung über `DISK_*` |

---

## Image-Varianten

| | **Volle Desktop-Version** | **Headless** |
|---|:---:|:---:|
| **Tag** | **`:latest`** | **`:headless`** (Alias `:slim`) |
| **Basis** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Volle Toolchain + Emoji/CJK + Headless-Preview** | ✅ | ✅ |
| **VNC-Desktop (`/vnc`) + Chromium + T3 Desktop** | ✅ (0 MB im Ruhezustand) | — |
| **Architekturen** | `amd64` + `arm64` | `amd64` + `arm64` |

---

## Schnellstart

> [!TIP]
> Bleibt `AUTH_TOKEN` leer, erscheint beim ersten Aufruf automatisch der Assistent zum Festlegen des Passworts.

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # :headless ohne GUI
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
      TZ: "Europe/Berlin"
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

---

## Umgebungsvariablen

| Variable | Standard | Beschreibung |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Einheitlicher Listen-Port und Bind-Adresse |
| `AUTH_TOKEN` | *(leer)* | Initiales Passwort (leer = Setup-Assistent) |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Pfade für Admin-Konsole und VNC (geschützt durch `RESERVED_ROUTE_PREFIXES`, inkl. Upstream `T3 Code Wrapped` `/wrapped`) |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Anzeigename der Instanz |
| `RELEASE_BASE_URL` | *(leer)* | Optionale Mirror-URL für T3-Releases (auch `T3CODE_RELEASE_BASE_URL`) |
| `MAX_RETAINED_VERSIONS` | `3` | Maximal lokal behaltene Versionen (Standard `3`, `0` = unbegrenzt; bereinigt älteste inaktive Slots automatisch unter Schutz der aktiven Version, in der Konsole änderbar) |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(aus)* | Automatisches Widerrufen von Offline-T3-Client-Sessions ab N Tagen Leerlauf (`1`–`365`, `0` = aus; prüft alle 6 Std. und sofort beim Aktivieren/Senken, schützt Online-Sessions, T3 Connect-Geräte & VNC Desktop; in der Konsole änderbar) |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(aus)* | Periodische automatische Bereinigung der 6 sicheren Kategorien aktivieren (Paket-/Tool-Caches, Updater-Tempdateien, Codex-Backups, alte verwaltete Tools, abgelaufene Antigravity-Scratch-Ordner & rotierte Logs; in der Konsole änderbar) |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | Intervall in Stunden für automatische Datenträgerbereinigung (`6`–`720`; in der Konsole änderbar) |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | Anzahl neuester Snapshots, die beim Bereinigen erhalten bleiben (Auto: `1`–`50`, manuell: `0`–`50`; in der Konsole änderbar) |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | Schützt Antigravity-`brain/*/scratch`-Verzeichnisse der letzten N Tage (`1`–`365`; in der Konsole änderbar) |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | Schützt Provider- & ACP-Logs der letzten N Tage (`1`–`365`; in der Konsole änderbar) |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(aus)* | Alte Snapshots oberhalb von `DISK_SNAPSHOT_KEEP_COUNT` bei automatischer Bereinigung ebenfalls entfernen (in der Konsole änderbar) |
| `PUID` / `PGID` | `1000` / `1000` | Worker-UID/GID (`0`/`0` für Root-Modus) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(leer)* | Einstellungen hinter Reverse Proxy (kombiniert mit `CLIENT_IP_HEADER` & `TRUSTED_PROXIES` zur Client-IP-Auflösung) |
| `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` | *(leer, `auto`)* / *(leer)* | IP-Header-Modus bei `TRUST_PROXY=true` (`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`) und vertrauenswürdige Proxy-IPs/CIDRs (leer = Loopback + RFC1918/ULA-Bridges; Rechts-nach-Links-Peeling & Konsolen-Diagnose) |
| `ALLOW_PUBLIC_WEBHOOKS` | *(leer, aus)* | Leer = Steuerung über Admin-UI; `1` leitet `/api/hooks/:hookId/:token` durch |
| `ALLOW_GUEST_SHARING` | *(leer, aus)* | Leer = Steuerung über Admin-UI; `1` leitet `/api/guest/*`, `/guest/*` und `/share/*` durch |
| `ALLOW_EXTERNAL_MCP` | *(leer, aus)* | Leer = Steuerung über Admin-UI; `1` gibt `/mcp`, `/.well-known/oauth-*` und `/oauth/mcp/*` für externe OAuth-2.1-Agenten frei (`/connect-agent`-Freigabe bleibt Gateway-geschützt) |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(leer, aus)* | Leer = Steuerung über Admin-UI; erlaubt Direktverbindungen (LAN/Tailscale/vertrauenswürdiges HTTPS) von T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` & Linked Environments (`Peer Links`) inkl. CSWSH-Cookie-Stripping (`adminPath`, `vncPath` & `/_t3gw/*` bleiben geschützt) |
| `IP_ACCESS_ENABLED` | *(leer, aus)* | Leer = Steuerung über Admin-UI; aktiviert Gateway-IPv4/IPv6/CIDR-Regeln für HTTP & WebSockets (mit `SELF_LOCKOUT_PREVENTED` & Loopback-Schutz; explizites `false` als Notfall-Entsperrung) |
| `IP_WHITELIST_SCOPE` | *(leer, `all`)* | Geltungsbereich der Allowlist: `all` (alle Routen) oder `passthrough` (nur unauthentifizierte Passthrough-Routen; Denylist immer global) |
| `IP_ALLOWLIST` / `IP_DENYLIST` | *(leer)* | Kommagetrennte erlaubte / gesperrte IPv4-/IPv6-/CIDR-Einträge (z. B. `192.168.1.0/24,100.64.0.0/10`); Denylist hat stets Vorrang vor Allowlist |
| `DISABLE_TELEMETRY` | `true` *(Telemetrie standardmäßig aus)* | Deaktiviert T3- & Antigravity-Telemetrie standardmäßig via `T3CODE_TELEMETRY_TIER=off`; `0` (oder Admin-UI) schaltet native 3-Stufen-Telemetrie (`Off` / `Minimal` / `Full`) frei, `1` erzwingt Aus |

Vollständige Vorlage: [`.env.example`](../.env.example).

---

## Erweitertes Deployment

### Root-berechtigte Container-Orchestrierung

#### Modus A: Standard-Root-Modus (Empfohlen)

Setze `user: "0:0"`, `PUID: "0"`, `PGID: "0"` und entferne `security_opt`, `cap_drop` und `cap_add`:

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest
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
      TZ: "Europe/Berlin"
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

#### Modus B: Privilegierter Root-Modus (`privileged: true`)

Füge `privileged: true` (oder gezieltes `cap_add` wie `NET_ADMIN`/`SYS_ADMIN`) nur bei Bedarf an Host-Kernel-Rechten hinzu.

> [!WARNING]
> **Hinweise zum Root-Modus**:
> 1. Die `0700`-Isolation von `/data/gateway` und `/data/snapshots` gegenüber KI-Agenten entfällt.
> 2. Neue Dateien in `./workspace` und `./data/*` gehören auf dem Host `root:root`.
> 3. Claude Code lehnt `--dangerously-skip-permissions` unter UID `0` ab.

---

## Lokale Entwicklung

```bash
pnpm install && pnpm build && pnpm typecheck && pnpm test
```

Siehe **[Architekturspezifikation (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** · Dank an [pingdotgg/t3code](https://github.com/pingdotgg/t3code) und [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker).
