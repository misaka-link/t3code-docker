<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · **Português**

Suíte Docker pronta para produção para o [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) oficial<br>
Gateway Web Admin no estilo T3 · Atualizações a quente sem patches · Controle T3 Connect · Desktop VNC sob demanda em um comando.

[![Suite](https://img.shields.io/badge/Suite-v0.2.10-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#variantes-de-imagem)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**[Recursos](#recursos)** · **[Variantes de Imagem](#variantes-de-imagem)** · **[Início Rápido](#início-rápido)** · **[Variáveis de Ambiente](#variáveis-de-ambiente)** · **[Deploy Avançado](#deploy-avançado)** · **[Desenvolvimento Local](#desenvolvimento-local)**

<sub>[Repositório oficial T3 Code](https://github.com/pingdotgg/t3code) · [Releases oficiais](https://github.com/pingdotgg/t3code/releases) · [Releases do projeto](https://github.com/misaka-link/t3code-docker/releases) · [Arquitetura](../docs/ARCHITECTURE.md)</sub>

</div>

## Recursos

| | |
|---|---|
| **Web Admin estilo T3** | Porta única (`:3080`) para WebUI (`/`), console (`/admin`) e VNC (`/vnc`), rotas editáveis a quente, UI bilíngue e temas claro/escuro |
| **Gateway seguro & pareamento idempotente** | Assistente inicial (`scrypt` + limite de taxa por IP); `T3AuthBridge` reutiliza `t3_session_*` sem acumular sessões duplicadas |
| **Atualizações a quente & vinculadas (Protocol 4)** | Suporte completo ao **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, compatibilidade `waitsForMigrations: true` no preflight de bancos grandes `#59972` e heartbeats `migrating` para migrações SQLite >30 min) para **Update everything** a partir do cliente (pré-staging `.deb` em segundo plano via `stageLatest()` + sincronização VNC na `:latest`, pré-backup SQLite online sem downtime antes de parar o servidor `#60023`/`#63498`/`#63687` via bloqueio exclusivo `node:sqlite`/dobramento WAL com descarte pós-commit `#54316` e rollback atômico preservando `.retained`), logs de tarefas SSE ao vivo (`TaskDrawer`) para downloads, trocas e autoatualizações do Version Hub, e troca rápida em `/admin` |
| **Controle visual do T3 Connect** | Solicitação de host por e-mail sem login local (`t3 connect --for <email>`) e Device-Code, painel `/admin` de MCP remoto OAuth 2.1 (`t3 mcp url`) para agentes externos (`/connect-agent` protegido pelo gateway), alternância sem refazer login, diagnóstico `QUIC`/`HTTP2`, Live Activities e aprovação de dispositivos |
| **Desktop VNC sob demanda** | `:latest` hiberna em **0 MB de RAM**; ao despertar executa T3 Desktop conectado ao servidor ativo e Chromium para OAuth em `localhost` |
| **Base completa & modo Root opcional** | Toolchain completo (`build-essential`, `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, fontes CJK e Emoji) com cache-busting dinâmico de `T3_VERSION` upstream no CI (atualiza o seed T3 mantendo 100% do cache da camada `base-dev`); isolamento dual-UID padrão e [orquestração Root](#orquestração-com-permissões-root) opcional |
| **Snapshots seguros** | Backups SQLite seguros para concorrência e **Workflows (`$T3CODE_HOME/workflows`)** (excluindo `userdata/bin`, modelos de voz/ONNX, worktrees e caches binários), suporte proxy a anexos de 2 GiB e ACP Registry, validação Zip-Slip, restauração com bloqueio e sincronização de preferências de UI Desktop/Web (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |

---

## Variantes de Imagem

| | **Desktop Completo** | **Headless** |
|---|:---:|:---:|
| **Tag** | **`:latest`** | **`:headless`** (alias `:slim`) |
| **Base** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Toolchain completo + Emoji/CJK + Preview headless** | ✅ | ✅ |
| **Desktop VNC (`/vnc`) + Chromium + T3 Desktop** | ✅ (0 MB ocioso) | — |
| **Arquiteturas** | `amd64` + `arm64` | `amd64` + `arm64` |

---

## Início Rápido

> [!TIP]
> Deixe `AUTH_TOKEN` vazio para abrir o assistente de criação de senha no primeiro acesso.

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # :headless sem GUI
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
      TZ: "America/Sao_Paulo"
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

## Variáveis de Ambiente

| Variável | Padrão | Descrição |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Porta e endereço de escuta unificados |
| `AUTH_TOKEN` | *(vazio)* | Senha inicial (vazio = assistente web) |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Caminhos do console e VNC |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Nome exibido da instância |
| `RELEASE_BASE_URL` | *(vazio)* | URL opcional de espelho de releases T3 (compatível com `T3CODE_RELEASE_BASE_URL`) |
| `PUID` / `PGID` | `1000` / `1000` | UID/GID do plano de trabalho (`0`/`0` para Root) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(vazio)* | Configuração atrás de proxy reverso |
| `ALLOW_PUBLIC_WEBHOOKS` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/api/hooks/:hookId/:token` |
| `ALLOW_GUEST_SHARING` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/api/guest/*`, `/guest/*` e `/share/*` |
| `ALLOW_EXTERNAL_MCP` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/mcp`, `/.well-known/oauth-*` e `/oauth/mcp/*` para agentes MCP OAuth 2.1 externos (aprovação `/connect-agent` permanece protegida pelo gateway) |
| `DISABLE_TELEMETRY` | `true` *(telemetria desativada)* | Desativada por padrão via `T3CODE_TELEMETRY_TIER=off` para T3 e Antigravity; `0` (ou via Admin UI) desbloqueia a telemetria nativa em 3 níveis (`Off` / `Minimal` / `Full`), `1` força desativada |

Modelo completo em [`.env.example`](../.env.example).

---

## Deploy Avançado

### Orquestração com Permissões Root

#### Modo A: Root Padrão (Recomendado)

Defina `user: "0:0"`, `PUID: "0"`, `PGID: "0"` e remova `security_opt`, `cap_drop` e `cap_add`:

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
      TZ: "America/Sao_Paulo"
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

Adicione `privileged: true` (ou `cap_add` granular como `NET_ADMIN`/`SYS_ADMIN`) apenas quando privilégios de kernel do host forem indispensáveis.

> [!WARNING]
> **Avisos do Modo Root**:
> 1. O isolamento `0700` de `/data/gateway` e `/data/snapshots` contra agentes de IA deixa de valer.
> 2. Novos arquivos em `./workspace` e `./data/*` terão proprietário `root:root` no host.
> 3. O Claude Code recusa `--dangerously-skip-permissions` rodando sob UID `0`.

---

## Desenvolvimento Local

```bash
pnpm install && pnpm build && pnpm typecheck && pnpm test
```

Consulte a **[Especificação de Arquitetura (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** · Créditos: [pingdotgg/t3code](https://github.com/pingdotgg/t3code) e [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker).
