<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · **Español** · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

Suite Docker lista para producción para el [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) oficial<br>
Pasarela Web Admin estilo T3 · Actualizaciones sin parches · Control T3 Connect · Escritorio VNC bajo demanda en un solo comando.

[![Suite](https://img.shields.io/badge/Suite-v0.2.10-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#variantes-de-imagen)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**[Capacidades](#capacidades)** · **[Variantes de Imagen](#variantes-de-imagen)** · **[Inicio Rápido](#inicio-rápido)** · **[Variables de Entorno](#variables-de-entorno)** · **[Despliegue Avanzado](#despliegue-avanzado)** · **[Desarrollo Local](#desarrollo-local)**

<sub>[Repositorio oficial T3 Code](https://github.com/pingdotgg/t3code) · [Releases oficiales](https://github.com/pingdotgg/t3code/releases) · [Releases del proyecto](https://github.com/misaka-link/t3code-docker/releases) · [Arquitectura](../docs/ARCHITECTURE.md)</sub>

</div>

## Capacidades

| | |
|---|---|
| **Web Admin estilo T3** | Puerto único (`:3080`) para WebUI (`/`), consola (`/admin`) y VNC (`/vnc`), rutas editables en caliente, interfaz bilingüe y tema claro/oscuro |
| **Puerta de seguridad y emparejamiento idempotente** | Asistente inicial con `scrypt` y límite por IP; `T3AuthBridge` reutiliza sesiones `t3_session_*` sin duplicar tokens |
| **Actualizaciones en caliente y vinculadas (Protocol 4)** | Soporte completo de **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, compatibilidad de verificación previa `waitsForMigrations: true` para bases grandes `#59972` y latidos `migrating` para migraciones SQLite de >30 min) para **Update everything** desde clientes (pre-despliegue `.deb` en segundo plano para `stageLatest()` + sincronización VNC en `:latest`, pre-respaldo SQLite en línea sin tiempo de inactividad antes de detener el servidor `#60023`/`#63498`/`#63687` con bloqueo exclusivo `node:sqlite`/plegado WAL, descarte tras commit `#54316` y restauración atómica con preservación `.retained`), registros de tareas SSE en vivo (`TaskDrawer`) para descargas, cambios y autoactualizaciones de Version Hub, y cambio instantáneo en `/admin` |
| **Control visual de T3 Connect** | Solicitud de host por correo sin inicio de sesión local (`t3 connect --for <email>`) y Device-Code, panel `/admin` de MCP remoto OAuth 2.1 (`t3 mcp url`) para agentes externos (`/connect-agent` protegido por pasarela), interruptor sin re-login, diagnóstico `QUIC`/`HTTP2`, Live Activities y aprobación de dispositivos |
| **Escritorio VNC bajo demanda** | `:latest` hiberna en **0 MB RAM**; al despertar ejecuta T3 Desktop conectado al servidor activo y Chromium con GUI para OAuth en `localhost` |
| **Base completa y modo Root opcional** | Compiladores (`build-essential`), `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, fuentes CJK y Emoji a color, con invalidación dinámica de caché `T3_VERSION` en CI (actualiza la semilla T3 conservando al 100% la caché de `base-dev`); aislamiento dual-UID por defecto y [orquestación Root](#orquestación-con-permisos-root) opcional |
| **Snapshots seguros** | Respaldos SQLite concurrentes seguros y **Workflows (`$T3CODE_HOME/workflows`)** (excluyendo `userdata/bin`, modelos de voz/ONNX, worktrees y cachés binarias), soporte proxy de adjuntos de 2 GiB y ACP Registry, protección Zip-Slip, restauración con bloqueo exclusivo y sincronización de preferencias UI Desktop/Web (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |

---

## Variantes de Imagen

| | **Escritorio Completo** | **Headless** |
|---|:---:|:---:|
| **Etiqueta** | **`:latest`** | **`:headless`** (alias `:slim`) |
| **Base** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Toolchain completo + Emoji/CJK + Preview headless** | ✅ | ✅ |
| **Escritorio VNC (`/vnc`) + Chromium + T3 Desktop** | ✅ (0 MB inactivo) | — |
| **Arquitecturas** | `amd64` + `arm64` | `amd64` + `arm64` |

---

## Inicio Rápido

> [!TIP]
> Si dejas `AUTH_TOKEN` vacío, al abrir la web por primera vez se iniciará el asistente de contraseña inicial.

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # Usa :headless sin GUI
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
      TZ: "UTC"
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

## Variables de Entorno

| Variable | Predeterminado | Descripción |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Puerto y dirección de escucha unificados |
| `AUTH_TOKEN` | *(vacío)* | Contraseña inicial (vacío = asistente web) |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Rutas de consola y escritorio VNC |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Nombre visible del entorno |
| `RELEASE_BASE_URL` | *(vacío)* | URL opcional de espejo de releases T3 (compatible con `T3CODE_RELEASE_BASE_URL`) |
| `PUID` / `PGID` | `1000` / `1000` | UID/GID del plano de trabajo (`0`/`0` para Root) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(vacío)* | Configuración detrás de proxy inverso |
| `ALLOW_PUBLIC_WEBHOOKS` | *(vacío, desactivado)* | Vacío = gestionado en Admin UI; `1` permite `/api/hooks/:hookId/:token` sin cookie de pasarela |
| `ALLOW_GUEST_SHARING` | *(vacío, desactivado)* | Vacío = gestionado en Admin UI; `1` permite `/api/guest/*`, `/guest/*` y `/share/*` |
| `ALLOW_EXTERNAL_MCP` | *(vacío, desactivado)* | Vacío = gestionado en Admin UI; `1` permite `/mcp`, `/.well-known/oauth-*` y `/oauth/mcp/*` para agentes MCP OAuth 2.1 externos (`/connect-agent` sigue protegido por pasarela) |
| `DISABLE_TELEMETRY` | `true` *(telemetría desactivada)* | Desactivada por defecto vía `T3CODE_TELEMETRY_TIER=off` para T3 y Antigravity; `0` (o desde Admin UI) desbloquea la telemetría nativa de 3 niveles (`Off` / `Minimal` / `Full`), `1` la fuerza desactivada |

Plantilla completa en [`.env.example`](../.env.example).

---

## Despliegue Avanzado

### Orquestación con Permisos Root

#### Modo A: Root Estándar (Recomendado)

Define `user: "0:0"`, `PUID: "0"`, `PGID: "0"` y elimina `security_opt`, `cap_drop` y `cap_add` para restaurar las capacidades Root estándar de Docker:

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

#### Modo B: Root Privilegiado (`privileged: true`)

Añade `privileged: true` (o `cap_add` específicos como `NET_ADMIN`/`SYS_ADMIN`) únicamente si necesitas privilegios de kernel del host (`mount`, `iptables`, DinD).

> [!WARNING]
> **Riesgos en modo Root**:
> 1. Se desactiva el aislamiento `0700` de `/data/gateway` y `/data/snapshots` frente a los agentes IA.
> 2. Los archivos creados en `./workspace` y `./data/*` pertenecerán a `root:root`.
> 3. Claude Code rechaza `--dangerously-skip-permissions` ejecutándose como UID `0`.

---

## Desarrollo Local

```bash
pnpm install && pnpm build && pnpm typecheck && pnpm test
```

Consulta la **[Especificación de Arquitectura (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** y agradecimientos a [pingdotgg/t3code](https://github.com/pingdotgg/t3code) y [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker).
