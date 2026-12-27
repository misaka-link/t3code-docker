<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · **Français** · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

Suite Docker clé en main pour le [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) officiel<br>
Passerelle Web Admin style T3 · Mises à jour à chaud sans patch · Contrôle T3 Connect · Bureau VNC à la demande en une commande.

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#variantes-dimage)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**[Fonctionnalités](#fonctionnalités)** · **[Variantes d'image](#variantes-dimage)** · **[Démarrage Rapide](#démarrage-rapide)** · **[Variables d'environnement](#variables-denvironnement)** · **[Déploiement Avancé](#déploiement-avancé)** · **[Développement Local](#développement-local)**

<sub>[Dépôt officiel T3 Code](https://github.com/pingdotgg/t3code) · [Releases officielles](https://github.com/pingdotgg/t3code/releases) · [Releases du projet](https://github.com/misaka-link/t3code-docker/releases) · [Architecture](../docs/ARCHITECTURE.md)</sub>

</div>

## Fonctionnalités

| | |
|---|---|
| **Web Admin style T3** | Port unique (`:3080`) pour WebUI (`/`), console (`/admin`) et bureau VNC (`/vnc`), chemins modifiables à chaud, interface bilingue et thèmes clair/sombre |
| **Portail de sécurité & appairage idempotent** | Assistant initial `scrypt` + limitation IP ; `T3AuthBridge` réutilise les cookies `t3_session_*` sans accumuler de sessions ; la console propose le **suivi d'inactivité et métadonnées d'appareil**, la **révocation groupée multi-sélection**, la **purge en un clic des sessions inactives** et la **purge automatique configurable** (`SESSION_AUTO_PRUNE_DAYS`, désactivée par défaut, toutes les 6 h en préservant les sessions en ligne, T3 Connect et VNC Desktop) |
| **Passthrough clients natifs & pare-feu IP** | **Passthrough direct pour clients natifs et environnements liés** (`ALLOW_NATIVE_CLIENT_PASSTHROUGH`, désactivé par défaut) autorisant les connexions directes LAN / Tailscale / HTTPS de confiance depuis T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` et Linked Environments (`Peer Links`) sur les API HTTP et WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) avec suppression des cookies cross-origin contre le CSWSH, tout en gardant `adminPath`, `vncPath` et `/_t3gw/*` protégés par mot de passe ; complété par la **résolution unifiée d'IP client réelle** (`TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES` avec dépilement de droite à gauche, anti-usurpation et diagnostic IP en direct dans la console) et la **liste blanche / liste noire IP** (`IP_ACCESS_ENABLED`, `IP_WHITELIST_SCOPE`, `IP_ALLOWLIST`, `IP_DENYLIST` en IPv4/IPv6/CIDR sur HTTP & WebSockets, priorité au refus, garde anti-verrouillage serveur `SELF_LOCKOUT_PREVENTED`, protection loopback et secours `IP_ACCESS_ENABLED=false`) |
| **Mises à jour à chaud & liées (Protocol 4)** | Prise en charge complète du **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, compatibilité `waitsForMigrations: true` pour le preflight des grandes bases et le rollback sûr `#59972`/`#60715` (compatible jusqu'à `v0.1.19-nightly`) et battements `migrating` pour les migrations SQLite >30 min) pour **Update everything** depuis le client (préparation `.deb` en arrière-plan via `stageLatest()` + synchro VNC sur `:latest`, pré-sauvegarde SQLite en ligne sans interruption avant l'arrêt du serveur `#60023`/`#63498`/`#63687` via verrou exclusif `node:sqlite` / repli WAL avec purge après commit `#54316` et restauration atomique préservant `.retained`), journaux de tâches SSE en direct (`TaskDrawer`), **rétention configurable des versions locales** (`MAX_RETAINED_VERSIONS`, `3` par défaut, `0` = illimité), **nettoyage en un clic des versions inactives** et bascule `/admin` |
| **Contrôle visuel T3 Connect** | Demande d'ajout d'hôte par e-mail sans connexion locale (`t3 connect --for <email>`) et Device-Code, carte `/admin` MCP distant OAuth 2.1 (`t3 mcp url`) pour agents externes (`/connect-agent` protégé par la passerelle), interrupteur sans reconnexion, diagnostic `QUIC`/`HTTP2`, Live Activities et approbation d'appareils |
| **Bureau VNC à la demande** | `:latest` hiberne à **0 Mo de RAM** ; réveille T3 Desktop connecté au serveur actif et Chromium pour les flux OAuth `localhost` |
| **Base complète & mode Root optionnel** | Chaîne de compilation complète (`build-essential`, `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, polices CJK/Emoji), installation/mise à jour/détection en un clic pour **GitHub Copilot CLI** (`copilot` / `@github/copilot`, aligné sur le `CopilotDriver` intégré dès T3 Code `v0.1.18+`) dans l'onglet **Agents & Toolchains** ; les images GHCR embarquent par défaut T3 Code stable **`v0.1.18`** (compatible jusqu'à **`v0.1.19-nightly`**) avec invalidation dynamique du cache CI `T3_VERSION` préservant à 100 % `base-dev` ; isolation double-UID par défaut et [orchestration Root](#orchestration-avec-droits-root) optionnelle |
| **Snapshots sécurisés** | Sauvegardes SQLite concurrentes sûres et **Workflows (`$T3CODE_HOME/workflows`)** (excluant `userdata/bin`, modèles vocaux/ONNX, worktrees et caches binaires), proxy de pièces jointes 2 Gio, détection ACP Registry, validation Zip-Slip, restauration verrouillée et synchro des préférences UI Desktop/Web (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |
| **Stockage & nettoyage disque** | Nouvel onglet **Stockage et nettoyage** dans `/admin` analysant l'espace des volumes/répertoires sur **3 groupes / 8 catégories** (caches sûrs de paquets/outils, rétention des anciens snapshots, dossiers `scratch` Antigravity historiques et journaux pivotés, cache V8/navigateur optionnel), avec journaux **SSE en direct (`TaskDrawer`)**, protections processus actifs, liens symboliques et abaissement de privilèges (Privilege-Drop), ainsi qu'un nettoyage automatique programmable via `DISK_*` |

---

## Variantes d'image

| | **Bureau Complet** | **Headless** |
|---|:---:|:---:|
| **Tag** | **`:latest`** | **`:headless`** (alias `:slim`) |
| **Base** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Outils complets + Emoji/CJK + Preview headless** | ✅ | ✅ |
| **Bureau VNC (`/vnc`) + Chromium + T3 Desktop** | ✅ (0 Mo en veille) | — |
| **Architectures** | `amd64` + `arm64` | `amd64` + `arm64` |

---

## Démarrage Rapide

> [!TIP]
> Laissez `AUTH_TOKEN` vide pour utiliser l'assistant de configuration du mot de passe au premier accès.

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # :headless sans interface graphique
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
      TZ: "Europe/Paris"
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

## Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Port et adresse d'écoute unifiés |
| `AUTH_TOKEN` | *(vide)* | Mot de passe initial (vide = assistant web) |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Chemins console et bureau VNC (protégés par `RESERVED_ROUTE_PREFIXES`, dont `/wrapped` de `T3 Code Wrapped`) |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Nom affiché de l'instance |
| `RELEASE_BASE_URL` | *(vide)* | URL miroir optionnelle pour les releases T3 (compatible `T3CODE_RELEASE_BASE_URL`) |
| `MAX_RETAINED_VERSIONS` | `3` | Nombre maximal de versions installées conservées localement (`3` par défaut, `0` = illimité ; purge automatiquement les plus anciennes versions inactives tout en préservant la version active, modifiable à chaud dans la console) |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(désactivé)* | Purge automatique des sessions client T3 hors ligne inactives depuis ≥ N jours (`1`–`365`, `0` désactive ; vérifie toutes les 6 h et immédiatement lors de l'activation ou de la réduction du seuil, en préservant les sessions en ligne, T3 Connect et VNC Desktop ; modifiable dans la console) |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(désactivé)* | Active le nettoyage disque périodique des 6 catégories sûres (caches paquets/outils, temporaires de mise à jour, sauvegardes Codex, anciens outils gérés, `scratch` Antigravity expirés et journaux pivotés ; modifiable dans la console) |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | Intervalle en heures entre les nettoyages disque automatiques (`6`–`720` ; modifiable dans la console) |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | Nombre de snapshots les plus récents conservés lors de la purge (auto : `1`–`50`, manuel : `0`–`50` ; modifiable dans la console) |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | Protège les dossiers Antigravity `brain/*/scratch` modifiés au cours des N derniers jours (`1`–`365` ; modifiable dans la console) |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | Protège les journaux des fournisseurs et ACP modifiés au cours des N derniers jours (`1`–`365` ; modifiable dans la console) |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(désactivé)* | Purge aussi automatiquement les anciens snapshots au-delà de `DISK_SNAPSHOT_KEEP_COUNT` lors du nettoyage planifié (modifiable dans la console) |
| `PUID` / `PGID` | `1000` / `1000` | UID/GID du plan de travail (`0`/`0` pour Root) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(vide)* | Paramètres derrière un reverse proxy (associé à `CLIENT_IP_HEADER` & `TRUSTED_PROXIES` pour résoudre l'IP client réelle) |
| `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` | *(vide, `auto`)* / *(vide)* | En-tête IP avec `TRUST_PROXY=true` (`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`) et IPs/CIDRs des proxies de confiance (vide = loopback + ponts privés RFC1918/ULA ; dépilement droite-gauche et diagnostic console) |
| `ALLOW_PUBLIC_WEBHOOKS` | *(vide, désactivé)* | Vide = géré via Admin UI ; `1` laisse passer `/api/hooks/:hookId/:token` |
| `ALLOW_GUEST_SHARING` | *(vide, désactivé)* | Vide = géré via Admin UI ; `1` laisse passer `/api/guest/*`, `/guest/*` et `/share/*` |
| `ALLOW_EXTERNAL_MCP` | *(vide, désactivé)* | Vide = géré via Admin UI ; `1` autorise `/mcp`, `/.well-known/oauth-*` et `/oauth/mcp/*` pour les agents MCP OAuth 2.1 externes (l'approbation `/connect-agent` reste protégée par la passerelle) |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(vide, désactivé)* | Vide = géré via Admin UI ; autorise la connexion directe (LAN/Tailscale/HTTPS de confiance) depuis T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` et Linked Environments (`Peer Links`) avec défense CSWSH (`adminPath`, `vncPath` et `/_t3gw/*` restent protégés) |
| `IP_ACCESS_ENABLED` | *(vide, désactivé)* | Vide = géré via Admin UI ; active le contrôle IPv4/IPv6/CIDR sur HTTP & WebSockets (avec `SELF_LOCKOUT_PREVENTED` et protection loopback ; définir `false` explicitement en cas de blocage) |
| `IP_WHITELIST_SCOPE` | *(vide, `all`)* | Portée de la liste blanche : `all` (toutes les routes) ou `passthrough` (routes passthrough non authentifiées uniquement ; la liste noire reste globale) |
| `IP_ALLOWLIST` / `IP_DENYLIST` | *(vide)* | Listes IPv4/IPv6/CIDR autorisées / refusées séparées par des virgules (ex. `192.168.1.0/24,100.64.0.0/10`) ; la liste de refus est toujours évaluée en priorité |
| `DISABLE_TELEMETRY` | `true` *(télémétrie désactivée)* | Désactivée par défaut via `T3CODE_TELEMETRY_TIER=off` pour T3 & Antigravity ; `0` (ou via Admin UI) débloque la télémétrie native à 3 niveaux (`Off` / `Minimal` / `Full`), `1` force la désactivation |

Modèle complet : [`.env.example`](../.env.example).

---

## Déploiement Avancé

### Orchestration avec droits Root

#### Mode A : Root standard (recommandé)

Définissez `user: "0:0"`, `PUID: "0"`, `PGID: "0"` et supprimez `security_opt`, `cap_drop` et `cap_add` :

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
      TZ: "Europe/Paris"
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

#### Mode B : Root privilégié (`privileged: true`)

Ajoutez `privileged: true` (ou des `cap_add` ciblés comme `NET_ADMIN`/`SYS_ADMIN`) uniquement si des privilèges noyau sont nécessaires.

> [!WARNING]
> **Points de vigilance en mode Root** :
> 1. L'isolation `0700` de `/data/gateway` et `/data/snapshots` vis-à-vis des agents IA est désactivée.
> 2. Les fichiers générés dans `./workspace` et `./data/*` appartiendront à `root:root`.
> 3. Claude Code refuse `--dangerously-skip-permissions` sous l'UID `0`.

---

## Développement Local

```bash
pnpm install && pnpm build && pnpm typecheck && pnpm test
```

Voir la **[Spécification d'Architecture (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** · Crédits : [pingdotgg/t3code](https://github.com/pingdotgg/t3code) et [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker).
