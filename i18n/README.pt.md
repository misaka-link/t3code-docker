<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · **Português**

Suíte Docker pronta para produção para o [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) oficial<br>
Gateway Web Admin no estilo T3 · Atualizações a quente sem patches · Controle T3 Connect · Desktop VNC sob demanda em um comando.

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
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
| **Gateway seguro & pareamento idempotente** | Assistente inicial (`scrypt` + limite de taxa por IP); `T3AuthBridge` reutiliza `t3_session_*` sem acumular sessões duplicadas; o console oferece **rastreamento de ociosidade e metadados do dispositivo**, **revogação em lote por seleção múltipla**, **limpeza em um clique de sessões ociosas** e **limpeza automática configurável** (`SESSION_AUTO_PRUNE_DAYS`, desativada por padrão, a cada 6 h preservando sessões online, T3 Connect e VNC Desktop) |
| **Passthrough para clientes nativos & firewall de IP** | **Passthrough direto para clientes nativos e ambientes vinculados** (`ALLOW_NATIVE_CLIENT_PASSTHROUGH`, padrão `false`) libera conexões diretas via LAN / Tailscale / HTTPS confiável de T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` e Linked Environments (`Peer Links`) em APIs HTTP e WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) com remoção de cookies cross-origin contra CSWSH, mantendo `adminPath`, `vncPath` e `/_t3gw/*` protegidos pela senha do gateway; aliado à **resolução unificada do IP real do cliente** (`TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES` com remoção de saltos da direita para a esquerda, proteção anti-spoofing e diagnóstico de IP ao vivo no console) e às **listas de permissão/bloqueio de IP** (`IP_ACCESS_ENABLED`, `IP_WHITELIST_SCOPE`, `IP_ALLOWLIST`, `IP_DENYLIST` com IPv4/IPv6/CIDR em HTTP e WebSockets, avaliação deny-first, proteção contra autobloqueio no servidor `SELF_LOCKOUT_PREVENTED`, salvaguarda de loopback e recuperação de emergência via `IP_ACCESS_ENABLED=false`) |
| **Atualizações a quente & vinculadas (Protocol 4)** | Suporte completo ao **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, compatibilidade `waitsForMigrations: true` no preflight de bancos grandes e rollback seguro `#59972`/`#60715` (compatível até `v0.1.19-nightly`) e heartbeats `migrating` para migrações SQLite >30 min) para **Update everything** a partir do cliente (pré-staging `.deb` em segundo plano via `stageLatest()` + sincronização VNC na `:latest`, pré-backup SQLite online sem downtime antes de parar o servidor `#60023`/`#63498`/`#63687` via bloqueio exclusivo `node:sqlite`/dobramento WAL com descarte pós-commit `#54316` e rollback atômico preservando `.retained`), logs de tarefas SSE ao vivo (`TaskDrawer`), **retenção configurável de versões locais** (`MAX_RETAINED_VERSIONS`, padrão `3`, `0` = ilimitado), **limpeza em um clique de versões inativas** e troca rápida em `/admin` |
| **Controle visual do T3 Connect** | Solicitação de host por e-mail sem login local (`t3 connect --for <email>`) e Device-Code, painel `/admin` de MCP remoto OAuth 2.1 (`t3 mcp url`) para agentes externos (`/connect-agent` protegido pelo gateway), alternância sem refazer login, diagnóstico `QUIC`/`HTTP2`, Live Activities e aprovação de dispositivos |
| **Desktop VNC sob demanda** | `:latest` hiberna em **0 MB de RAM**; ao despertar executa T3 Desktop conectado ao servidor ativo e Chromium para OAuth em `localhost` |
| **Base completa & modo Root opcional** | Toolchain completo (`build-essential`, `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, fontes CJK e Emoji), com instalação/atualização/sondagem em um clique para **GitHub Copilot CLI** (`copilot` / `@github/copilot`, alinhado ao `CopilotDriver` nativo do T3 Code `v0.1.18+`) na aba **Agents & Toolchains**; as imagens GHCR trazem por padrão o T3 Code estável **`v0.1.18`** (compatível até **`v0.1.19-nightly`**) com cache-busting dinâmico de `T3_VERSION` no CI mantendo 100% do cache de `base-dev`; isolamento dual-UID padrão e [orquestração Root](#orquestração-com-permissões-root) opcional |
| **Snapshots seguros** | Backups SQLite seguros para concorrência e **Workflows (`$T3CODE_HOME/workflows`)** (excluindo `userdata/bin`, modelos de voz/ONNX, worktrees e caches binários), suporte proxy a anexos de 2 GiB e ACP Registry, validação Zip-Slip, restauração com bloqueio e sincronização de preferências de UI Desktop/Web (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |
| **Armazenamento & limpeza de disco** | Nova aba **Armazenamento e Limpeza** em `/admin` com inspeção de volumes/diretórios e **3 grupos / 8 categorias** (caches seguros de pacotes/ferramentas, retenção de snapshots antigos, `scratch` histórico do Antigravity e logs rotacionados, cache opcional de V8/navegador), logs **SSE em tempo real (`TaskDrawer`)**, proteções contra processos ativos, symlinks e redução de privilégios (Privilege-Drop), além de limpeza automática agendada via `DISK_*` |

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
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Caminhos do console e VNC (protegidos por `RESERVED_ROUTE_PREFIXES`, incl. `/wrapped` do `T3 Code Wrapped`) |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Nome exibido da instância |
| `RELEASE_BASE_URL` | *(vazio)* | URL opcional de espelho de releases T3 (compatível com `T3CODE_RELEASE_BASE_URL`) |
| `MAX_RETAINED_VERSIONS` | `3` | Máximo de versões instaladas mantidas localmente (padrão `3`, `0` = ilimitado; remove automaticamente as inativas mais antigas preservando a versão ativa, editável no console) |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(desativado)* | Revogação automática de sessões cliente T3 offline ociosas há ≥ N dias (`1`–`365`, `0` desativa; executa a cada 6 h e imediatamente ao ativar ou reduzir o limite, preservando sessões online, T3 Connect e VNC Desktop; editável no console) |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(desativado)* | Ativa limpeza periódica automática de disco para as 6 categorias seguras (caches de pacotes/ferramentas, temporários do atualizador, backups do Codex, ferramentas antigas, `scratch` expirado do Antigravity e logs rotacionados; editável no console) |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | Intervalo em horas entre execuções da limpeza automática de disco (`6`–`720`; editável no console) |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | Quantidade de snapshots mais recentes mantidos ao limpar snapshots antigos (auto: `1`–`50`, manual: `0`–`50`; editável no console) |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | Protege diretórios `brain/*/scratch` do Antigravity modificados nos últimos N dias (`1`–`365`; editável no console) |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | Protege logs de provedores e ACP modificados nos últimos N dias (`1`–`365`; editável no console) |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(desativado)* | Remove também snapshots antigos além de `DISK_SNAPSHOT_KEEP_COUNT` durante a limpeza automática agendada (editável no console) |
| `PUID` / `PGID` | `1000` / `1000` | UID/GID do plano de trabalho (`0`/`0` para Root) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(vazio)* | Configuração atrás de proxy reverso (combinado com `CLIENT_IP_HEADER` e `TRUSTED_PROXIES` para resolver o IP real do cliente) |
| `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` | *(vazio, `auto`)* / *(vazio)* | Cabeçalho de IP com `TRUST_PROXY=true` (`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`) e IPs/CIDRs de proxies confiáveis (vazio = loopback + pontes privadas RFC1918/ULA; remoção direita-esquerda e diagnóstico no console) |
| `ALLOW_PUBLIC_WEBHOOKS` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/api/hooks/:hookId/:token` |
| `ALLOW_GUEST_SHARING` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/api/guest/*`, `/guest/*` e `/share/*` |
| `ALLOW_EXTERNAL_MCP` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; `1` libera `/mcp`, `/.well-known/oauth-*` e `/oauth/mcp/*` para agentes MCP OAuth 2.1 externos (aprovação `/connect-agent` permanece protegida pelo gateway) |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; libera conexão direta (LAN/Tailscale/HTTPS confiável) de T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` e Linked Environments (`Peer Links`) com defesa CSWSH (`adminPath`, `vncPath` e `/_t3gw/*` seguem protegidos) |
| `IP_ACCESS_ENABLED` | *(vazio, desativado)* | Vazio = gerenciado no Admin UI; ativa controle IPv4/IPv6/CIDR em HTTP e WebSockets (com `SELF_LOCKOUT_PREVENTED` e proteção loopback; defina `false` explicitamente para recuperação de emergência) |
| `IP_WHITELIST_SCOPE` | *(vazio, `all`)* | Escopo da lista de permissão: `all` (todas as rotas) ou `passthrough` (somente rotas passthrough sem autenticação; a lista de bloqueio é sempre global) |
| `IP_ALLOWLIST` / `IP_DENYLIST` | *(vazio)* | Listas IPv4/IPv6/CIDR permitidas / bloqueadas separadas por vírgula (ex.: `192.168.1.0/24,100.64.0.0/10`); a lista de bloqueio sempre tem prioridade |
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
