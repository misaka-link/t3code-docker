<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · **Русский** · [Português](README.pt.md)

Готовый к продакшену Docker-комплект для официального [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code)<br>
Web Admin шлюз в стиле T3 · Горячие обновления без патчей · Управление T3 Connect · VNC-рабочий стол по запросу одной командой.

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#выбор-образа)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**[Возможности](#возможности)** · **[Выбор образа](#выбор-образа)** · **[Быстрый старт](#быстрый-старт)** · **[Переменные среды](#переменные-среды)** · **[Продвинутое развертывание](#продвинутое-развертывание)** · **[Локальная разработка](#локальная-разработка)**

<sub>[Официальный T3 Code](https://github.com/pingdotgg/t3code) · [Официальные релизы](https://github.com/pingdotgg/t3code/releases) · [Релизы проекта](https://github.com/misaka-link/t3code-docker/releases) · [Архитектура](../docs/ARCHITECTURE.md)</sub>

</div>

## Возможности

| | |
|---|---|
| **Web Admin в стиле T3** | Единый порт (`:3080`) для WebUI (`/`), консоли (`/admin`) и VNC (`/vnc`), горячее изменение путей, двуязычный интерфейс и светлая/тёмная темы |
| **Шлюз безопасности и идемпотентный pairing** | Мастер первичного пароля (`scrypt` + IP rate limit); `T3AuthBridge` переиспользует `t3_session_*` без дублирования сессий; консоль поддерживает **отслеживание времени простоя и метаданных устройств**, **массовый отзыв выбранных сессий**, **очистку неактивных сессий в один клик** и **настраиваемую автоочистку** (`SESSION_AUTO_PRUNE_DAYS`, выкл. по умолчанию, каждые 6 ч с сохранением онлайн-сессий, устройств T3 Connect и VNC Desktop) |
| **Прямой проброс нативных клиентов и IP-фильтр** | Опциональный **прямой проброс нативных клиентов T3 и связанных сред** (`ALLOW_NATIVE_CLIENT_PASSTHROUGH`, по умолчанию `false`) открывает прямые подключения по LAN / Tailscale / доверенному HTTPS из T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` и Linked Environments (`Peer Links`) для HTTP API и WebSockets (`/ws`, `/ws/voice`, `/api/preview/tunnel`, `/api/preview-stream/ws`) с удалением cross-origin cookie для защиты от CSWSH, сохраняя `adminPath`, `vncPath` и `/_t3gw/*` за паролем шлюза; дополняется **единым определением реального IP клиента** (`TRUST_PROXY`, `CLIENT_IP_HEADER`, `TRUSTED_PROXIES` с очисткой хопов справа налево, защитой от подмены и живой диагностикой IP в консоли) и **IP-списками разрешений/запретов шлюза** (`IP_ACCESS_ENABLED`, `IP_WHITELIST_SCOPE`, `IP_ALLOWLIST`, `IP_DENYLIST` для IPv4/IPv6/CIDR по HTTP и WebSockets, приоритет запрета, серверная защита от самоблокировки `SELF_LOCKOUT_PREVENTED`, защита loopback и аварийный сброс через `IP_ACCESS_ENABLED=false`) |
| **Горячие и связанные обновления (Protocol 4)** | Полная поддержка **Service Launcher Protocol 4** (`selfUpdate: "boot-service"`, совместимость `waitsForMigrations: true` для preflight крупных БД и безопасного отката `#59972`/`#60715` (совместимо вплоть до `v0.1.19-nightly`) и `migrating`-heartbeat для долгих миграций SQLite >30 мин) для **Update everything** из клиента (фоновая предзагрузка `.deb` для `stageLatest()` без простоя + синхронизация VNC в `:latest`, онлайн-предбэкап SQLite без простоя до остановки сервера `#60023`/`#63498`/`#63687` с эксклюзивной блокировкой `node:sqlite`/свёрткой WAL, удалением после commit `#54316` и атомарным откатом с сохранением `.retained`), потоковые SSE-логи задач (`TaskDrawer`), **настраиваемый лимит хранения локальных версий** (`MAX_RETAINED_VERSIONS`, по умолчанию `3`, `0` = без лимита), **очистка неактивных версий в один клик** и мгновенное переключение в `/admin` |
| **Управление T3 Connect** | Запрос подключения хоста по email без локального входа (`t3 connect --for <email>`) и Device-Code, панель `/admin` удалённого OAuth 2.1 MCP (`t3 mcp url`) для внешних агентов (одобрение `/connect-agent` под защитой шлюза), переключатель без повторного входа, диагностика `QUIC`/`HTTP2`, Live Activities и одобрение устройств |
| **VNC-рабочий стол по запросу** | `:latest` в спящем режиме потребляет **0 МБ ОЗУ**; при запуске открывает T3 Desktop (подключённый к живому `t3 serve`) и Chromium для `localhost` OAuth |
| **Полная база разработки и опциональный Root** | Полный набор инструментов (`build-essential`, `git`/`gh`, `Node 22`, `Python3+uv`, `mise`, `op`, CJK/Emoji шрифты), первоклассная установка/обновление/проверка **GitHub Copilot CLI** (`copilot` / `@github/copilot`, в соответствии со встроенным `CopilotDriver` в T3 Code `v0.1.18+`) в один клик на вкладке **Agents & Toolchains**; образы GHCR по умолчанию содержат стабильный T3 Code **`v0.1.18`** (совместимость вплоть до **`v0.1.19-nightly`**) с динамическим сбросом кэша `T3_VERSION` в CI при 100% сохранении `base-dev`; по умолчанию изоляция двух UID, также поддерживается [запуск с правами Root](#оркестрация-контейнера-с-правами-root) |
| **Безопасные снимки** | Потокобезопасные бэкапы SQLite и **Workflows (`$T3CODE_HOME/workflows`)** (с исключением `userdata/bin`, речевых/ONNX-моделей, worktrees и бинарных кэшей), поддержка прямых загрузок до 2 ГиБ и ACP Registry, защита от Zip-Slip и синхронизация UI-настроек Desktop/Web (`t3code:voice-cleanup-grant:v1`, `t3code:voice-raw-audio:v1`, `t3code:last-invoked-script-by-project`) |
| **Хранилище и очистка диска** | Вкладка **Хранилище и очистка** в `/admin` со сканированием томов/каталогов и **3 группами / 8 категориями** (безопасные кэши пакетов/инструментов, хранение старых снимков, исторический `scratch` Antigravity и ротированные логи, опциональный кэш V8/браузера), потоковыми **SSE-логами (`TaskDrawer`)**, защитой от активных процессов, выходом за границы через симлинки и понижением привилегий (Privilege-Drop), а также планируемой автоочисткой через `DISK_*` |

---

## Выбор образа

| | **Полный с рабочим столом** | **Headless** |
|---|:---:|:---:|
| **Тег** | **`:latest`** | **`:headless`** (алиас `:slim`) |
| **База** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **Полный toolchain + Emoji/CJK + Headless Preview** | ✅ | ✅ |
| **VNC (`/vnc`) + Chromium + T3 Desktop** | ✅ (0 МБ в простое) | — |
| **Архитектуры** | `amd64` + `arm64` | `amd64` + `arm64` |

---

## Быстрый старт

> [!TIP]
> Оставьте `AUTH_TOKEN` пустым — при первом входе откроется мастер настройки пароля.

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # :headless без GUI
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

## Переменные среды

| Переменная | По умолчанию | Описание |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | Единый порт и адрес прослушивания |
| `AUTH_TOKEN` | *(пусто)* | Начальный пароль (пусто = веб-мастер) |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | Пути админ-панели и VNC (защищены через `RESERVED_ROUTE_PREFIXES`, вкл. `/wrapped` для `T3 Code Wrapped`) |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | Отображаемое имя инстанса |
| `RELEASE_BASE_URL` | *(пусто)* | Необязательный URL зеркала релизов T3 (совместим с `T3CODE_RELEASE_BASE_URL`) |
| `MAX_RETAINED_VERSIONS` | `3` | Максимум локально хранимых установленных версий (по умолчанию `3`, `0` = без ограничений; автоматически удаляет старые неактивные слоты, всегда сохраняя активную версию; изменяется в консоли) |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(выкл.)* | Автоматический отзыв офлайн-сессий клиентов T3, простаивающих ≥ N дней (`1`–`365`, `0` отключает; проверяет каждые 6 ч и сразу при включении или снижении порога, сохраняя онлайн-сессии, устройства T3 Connect и VNC Desktop; изменяется в консоли) |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(выкл.)* | Включает периодическую фоновую очистку диска для 6 безопасных категорий (кэши пакетов/инструментов, временные файлы обновлений, бэкапы Codex, устаревшие инструменты, старый `scratch` Antigravity и ротированные логи; изменяется в консоли) |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | Интервал в часах между запусками автоматической очистки диска (`6`–`720`; изменяется в консоли) |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | Число последних снимков, сохраняемых при очистке старых снимков (авто: `1`–`50`, вручную: `0`–`50`; изменяется в консоли) |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | Защищает каталоги `brain/*/scratch` Antigravity, изменявшиеся за последние N дней (`1`–`365`; изменяется в консоли) |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | Защищает логи провайдеров и ACP, изменявшиеся за последние N дней (`1`–`365`; изменяется в консоли) |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(выкл.)* | Дополнительно удалять старые снимки сверх `DISK_SNAPSHOT_KEEP_COUNT` при плановой автоочистке (изменяется в консоли) |
| `PUID` / `PGID` | `1000` / `1000` | UID/GID рабочего процесса (`0`/`0` для Root) |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(пусто)* | Настройки за обратным прокси (совместно с `CLIENT_IP_HEADER` и `TRUSTED_PROXIES` для определения реального IP клиента) |
| `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` | *(пусто, `auto`)* / *(пусто)* | Заголовок IP при `TRUST_PROXY=true` (`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`) и доверенные IP/CIDR прокси (пусто = loopback + приватные мосты RFC1918/ULA; разбор справа налево и диагностика в консоли) |
| `ALLOW_PUBLIC_WEBHOOKS` | *(пусто, выкл.)* | Пусто = управление в Admin UI; `1` пропускает `/api/hooks/:hookId/:token` |
| `ALLOW_GUEST_SHARING` | *(пусто, выкл.)* | Пусто = управление в Admin UI; `1` пропускает `/api/guest/*`, `/guest/*` и `/share/*` |
| `ALLOW_EXTERNAL_MCP` | *(пусто, выкл.)* | Пусто = управление в Admin UI; `1` пропускает `/mcp`, `/.well-known/oauth-*` и `/oauth/mcp/*` для внешних OAuth 2.1 MCP-агентов (`/connect-agent` остаётся защищённым шлюзом) |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(пусто, выкл.)* | Пусто = управление в Admin UI; разрешает прямое подключение (LAN/Tailscale/доверенный HTTPS) от T3 Desktop (`Add route`), T3 Mobile, `app.t3.codes` и Linked Environments (`Peer Links`) с защитой от CSWSH (`adminPath`, `vncPath` и `/_t3gw/*` остаются защищены) |
| `IP_ACCESS_ENABLED` | *(пусто, выкл.)* | Пусто = управление в Admin UI; включает IPv4/IPv6/CIDR-контроль шлюза для HTTP и WebSockets (с `SELF_LOCKOUT_PREVENTED` и защитой loopback; явное `false` служит аварийным выходом при блокировке) |
| `IP_WHITELIST_SCOPE` | *(пусто, `all`)* | Область действия белого списка: `all` (все маршруты) или `passthrough` (только неаутентифицированные passthrough-маршруты; чёрный список всегда глобален) |
| `IP_ALLOWLIST` / `IP_DENYLIST` | *(пусто)* | Разрешённые / запрещённые IPv4/IPv6/CIDR через запятую (напр. `192.168.1.0/24,100.64.0.0/10`); чёрный список всегда проверяется раньше белого |
| `DISABLE_TELEMETRY` | `true` *(телеметрия откл. по умолч.)* | Отключена по умолчанию через `T3CODE_TELEMETRY_TIER=off` для T3 и Antigravity; `0` (или в Admin UI) открывает нативную 3-уровневую телеметрию (`Off` / `Minimal` / `Full`), `1` принудительно отключает |

Полный шаблон: [`.env.example`](../.env.example).

---

## Продвинутое развертывание

### Оркестрация контейнера с правами Root

#### Вариант A: Стандартный режим Root (рекомендуется)

Укажите `user: "0:0"`, `PUID: "0"`, `PGID: "0"` и уберите `security_opt`, `cap_drop` и `cap_add`:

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

#### Вариант B: Привилегированный режим Root (`privileged: true`)

Добавьте `privileged: true` (или точечный `cap_add`, например `NET_ADMIN`/`SYS_ADMIN`) только при необходимости привилегий ядра хоста.

> [!WARNING]
> **Важно при запуске от Root**:
> 1. Изоляция `0700` каталогов `/data/gateway` и `/data/snapshots` от ИИ-агентов перестаёт действовать.
> 2. Новые файлы в `./workspace` и `./data/*` на хосте будут принадлежать `root:root`.
> 3. Claude Code отказывается запускаться с `--dangerously-skip-permissions` под UID `0`.

---

## Локальная разработка

```bash
pnpm install && pnpm build && pnpm typecheck && pnpm test
```

Подробнее в **[Спецификации архитектуры (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** · Благодарности: [pingdotgg/t3code](https://github.com/pingdotgg/t3code) и [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker).
