<div align="center">

# T3 Code Docker

**简体中文** · [English](i18n/README.en.md) · [日本語](i18n/README.ja.md) · [Español](i18n/README.es.md) · [Français](i18n/README.fr.md) · [Deutsch](i18n/README.de.md) · [Русский](i18n/README.ru.md) · [Português](i18n/README.pt.md)

专为官方 [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) 打造的开箱即用容器化套件<br>
1:1 同源 Web Admin 安全网关 · 官方原版零补丁热更新 · T3 Connect 管控 · 按需休眠 VNC 桌面，一条命令启动。

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#镜像选型)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

全仓 **100% TypeScript (`strict: true`) + Fastify + React 19 + Tailwind CSS v4** 构建 ｜ 零侵入官方原版产物（Zero Monkey-Patching）

**[核心能力](#核心能力)** · **[镜像选型](#镜像选型)** · **[快速启动](#快速启动)** · **[环境变量](#环境变量)** · **[进阶部署](#进阶部署)** · **[本地开发](#本地开发)**

<sub>[官方 T3 Code 仓库](https://github.com/pingdotgg/t3code) · [官方 Releases](https://github.com/pingdotgg/t3code/releases) · [本项目 Releases](https://github.com/misaka-link/t3code-docker/releases) · [系统架构设计书](docs/ARCHITECTURE.md)</sub>

</div>

## 核心能力

| | |
|---|---|
| **1:1 同源 Web Admin** | 复刻 T3 Code 官方视觉规范；单端口（默认 `:3080`）统一承载 WebUI（`/`）、管理控制台（`/admin`）与虚拟桌面（`/vnc`），支持 **2 GiB 大附件直连/Tailscale 上传透传**（自动净化 Docker 网桥 `X-Forwarded-For` 与 `95s` Keep-Alive）、免重启热修改路径、中英双语（默认 `zh-CN`）及深浅色主题 |
| **安全门禁与零重复签发** | 首次访问自动进入初始化设密向导（`scrypt` 哈希 + IP 防爆破限流）；`T3AuthBridge` 基于原生 `t3_session_*` 检测与 Singleflight 互斥锁，实现输一次网关口令直进 WebUI 且绝不堆积重复会话；控制台支持 **活跃会话闲置时长与设备信息追踪**、**多选批量吊销**、**一键清理闲置会话** 及可配置 **长期闲置会话自动清理**（`SESSION_AUTO_PRUNE_DAYS`，默认关闭，每 6 小时巡检且始终保留在线会话、T3 Connect 设备与 VNC Desktop） |
| **原生客户端直连与 IP 门禁** | 可选开启 **T3 原生客户端与联动环境直通**（`ALLOW_NATIVE_CLIENT_PASSTHROUGH`，默认关闭），支持 T3 Desktop（`Add route`）、T3 Mobile、`app.t3.codes` 与联动环境（`Peer Links`）经局域网、Tailscale 或受信任 HTTPS 反代直连 HTTP API 与 WebSocket（`/ws`、`/ws/voice`、`/api/preview/tunnel`、`/api/preview-stream/ws`），并内置跨源 Cookie 剥离（CSWSH 防御），同时始终将管理后台（`adminPath`）、`vncPath` 与 `/_t3gw/*` 锁死在网关口令之后；配套 **统一真实客户端 IP 解析**（`TRUST_PROXY` / `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` 右向左逐跳剥离、可信代理防伪造与控制台实时 IP 诊断）与 **网关级 IP 黑白名单**（`IP_ACCESS_ENABLED` / `IP_WHITELIST_SCOPE` / `IP_ALLOWLIST` / `IP_DENYLIST`，全覆盖 HTTP & WebSocket、IPv4/IPv6/CIDR、黑名单优先、服务端防自锁 `SELF_LOCKOUT_PREVENTED`、回环保护与 `IP_ACCESS_ENABLED=false` 应急恢复） |
| **原版热更新与跨端联动升级** | 完整实现上游 **Service Launcher Protocol 4**（`selfUpdate: "boot-service"`，声明 `waitsForMigrations: true` 适配大库迁移与安全回滚预检 `#59972` / `#60715`（兼容至 `v0.1.19-nightly`）并支持 `migrating` 长迁移心跳保障 >30 分钟 SQLite 升级），支持从桌面/手机客户端一键 **Update everything** 联动升级容器（`full` 镜像响应上游 `stageLatest()` 后台零停机预解包 `.deb` 并同步重启 VNC 桌面；停服前先行完成零停机在线 SQLite 试运行预备份 `#60023` / `#63498` / `#63687`，附带 `node:sqlite` 独占锁 / WAL 折叠、`committed` 原子清理 `#54316` 与保留 `.retained` 现场备份的原子回滚还原），内置实时 SSE 任务日志抽屉（`TaskDrawer`）、切换前确认弹窗（默认不备份，可选不备份 / 仅配置 / 全量快照）、持久化联动自更新快照策略（`LINKED_UPDATE_SNAPSHOT_MODE`，默认 `none`），以及可配置的 **本地历史版本保留上限**（`MAX_RETAINED_VERSIONS`，默认保留最新 `3` 个版本、`0` 表示不限制，自动清理最旧非激活槽位）与 **一键清理其他版本** |
| **T3 Connect 可视化管控** | 同时支持 **免本机登录按邮箱发起接入请求 (`t3 connect --for <email>`)** 与无头设备码（Device-Code）绑定，内置 **外部 Agent 远程 OAuth 2.1 MCP (`t3 mcp url`)** 接入卡片与门禁开关（一键复制 Claude Code / Codex 接入命令，审批页 `/connect-agent` 仍受网关口令保护），支持保留授权免重登随时开/关云隧道、连通性（QUIC/HTTP2）诊断、手机端实时进度推送与接入设备审批 |
| **按需休眠 VNC 桌面** | `:latest` 镜像内置默认 **0 MB 内存休眠**的虚拟桌面，唤醒后支持 T3 官方桌面版客户端模式挂载运行中的 `t3 serve`（双端实时同步、关桌面不断任务）与有头 Chromium（闭环 `localhost` OAuth 登录） |
| **三选一浏览器引擎** | 默认使用 T3 原生内置无头 `preview_*` 流式浏览器零额外开销；可按需切换至 `@t3-docker/desktop-browser-mcp`（有头桌面懒唤醒）或独立无头 `@playwright/mcp` |
| **满血底座与双模式权限** | 双镜像共享完整编译链（`build-essential`、`git`/`gh`、`Node 22`、`Python3 + uv`、`mise`、`1Password CLI (op)`、**控制台「Agents 与工具链」一等公民一键安装/升级/探测 GitHub Copilot CLI (`copilot` / `@github/copilot`，对齐上游 T3 Code `v0.1.18+` 原生 `CopilotDriver`) 及 ACP Registry (`npx`/`uvx`/二进制) / Muse Code / Kiro 等多 Provider 探测**、`libvulkan1` 本地语音合成支持、全彩 `Noto Color Emoji` 与中日韩及 `sv` 等 13 语系 Locale）；默认双 UID 安全隔离，亦支持 [Root 权限编排启动](#root-权限启动容器编排) |
| **安全快照与配置同步** | 支持并发安全的 SQLite 在线一致性快照与自定义 **Workflows (`$T3CODE_HOME/workflows`)** 备份还原（深度瘦身自动排除 `server-browser/profiles`、`providers/**` 缓存/内置资产/临时日志与 `.system_generated` 聊天转储、语音/ONNX 模型、worktree 与瞬态进程台账；`config` 轻量模式更内置 **2 MiB 单文件兜底上限**与非破坏性还原）、Zip-Slip 归档校验、停服原子还原，以及 Desktop 与 Web 环境 UI 偏好同步（含 `t3code:voice-cleanup-grant:v1`、`t3code:voice-raw-audio:v1`、`t3code:last-invoked-script-by-project` 等语音与项目脚本记忆键） |
| **存储空间与磁盘清理** | 控制台新增 **「存储与清理」** 页签，实时扫描 `/data`、`/home/coder`、`/workspace` 与根挂载卷空间及主要目录占用分布；内置 **3 大清理分组 / 8 类目标**——**安全包与工具缓存**（`pkg_caches`、`updater_and_temp`、`codex_tmp_backups`、`old_managed_tools`）、**历史快照保留裁剪**（`old_snapshots`，按 `DISK_SNAPSHOT_KEEP_COUNT` 默认保留最新 `2` 份）、**历史 Antigravity Scratch 与轮转日志**（`antigravity_scratch` 默认保护近 `1` 天、`rotated_logs` 默认保护近 `7` 天）及**可选 V8 / 浏览器缓存**（`v8_browser_caches`，谨慎项默认不勾选）；支持 **SSE 实时任务日志抽屉（`TaskDrawer`）**、**活跃进程占用拦截**、**符号链接防越界校验**与**降权安全删除（Privilege-Drop）**，并可通过 `DISK_AUTO_CLEANUP_*` 开启周期性安全自动清理 |

---

## 镜像选型

两款镜像由 GitHub Actions 原生 `linux/amd64` + `linux/arm64` 双架构自动构建（GHCR 镜像默认预置上游稳定版 T3 Code **`v0.1.18`** 并兼容至 **`v0.1.19-nightly`**；CI 动态解析上游最新稳定版 `T3_VERSION` 精准击穿末级种子层缓存自动刷新内置 T3 Code，同时 100% 复用 `base-dev` 底座缓存），共享 **100% 一致的满血研发与编译底座**，唯一差异仅为是否搭载按需虚拟桌面与有头 GUI 组件：

| | **完整桌面版** | **无桌面版** |
|---|:---:|:---:|
| **镜像标签** | **`:latest`** | **`:headless`**（别名 `:slim`） |
| **定位** | 默认推荐 · 含按需桌面与有头浏览器 | 纯 Web / 低资源主机 · 物理剥离 GUI |
| **基础底座** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **研发编译链（`gcc`/`git`/`gh`/`Node`/`uv`/`mise`/`rg`/`ffmpeg`）** | ✅ 100% 满血 | ✅ 100% 满血 |
| **全彩 Emoji（`Noto Color Emoji`）与中日韩字体** | ✅ 100% 满血 | ✅ 100% 满血 |
| **T3 内置无头流式浏览器（`preview_*` / `html_render`）** | ✅ | ✅ |
| **网关控制台 · 版本热更新 · T3 Connect · Providers · 快照** | ✅ | ✅ |
| **按需休眠 VNC 桌面（`/vnc`）+ 有头 Chromium + T3 桌面版** | ✅（默认休眠 0 内存） | —（后台自动隐藏桌面页） |
| **支持架构** | `amd64` + `arm64` | `amd64` + `arm64` |

> **怎么选**：日常主力或需要容器内有头浏览器完成 OAuth 登录选 `:latest`（桌面默认休眠不占内存）；仅使用 WebUI 与无头预览、希望更小镜像体积选 `:headless`（或 `:slim`）。

<details>
<summary><b>标签规范</b>：浮动标签、版本锁定标签与拉取命令</summary>

<br>

镜像仓库：`ghcr.io/misaka-link/t3code-docker`（[查看 GHCR 包主页](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)）。

| 变体 | 浮动标签 | 版本锁定标签 | 别名 | 架构 |
|---|---|---|---|---|
| 完整桌面版 | `:latest` | `:0.2.12` · `:v0.2.12` | — | `linux/amd64` · `linux/arm64` |
| 无桌面版 | `:headless` | `:0.2.12-headless` · `:v0.2.12-headless` | `:slim` | `linux/amd64` · `linux/arm64` |

```bash
# 完整桌面版（默认）
docker pull ghcr.io/misaka-link/t3code-docker:latest

# 无桌面满血研发版（亦可使用 :slim）
docker pull ghcr.io/misaka-link/t3code-docker:headless
```

</details>

---

## 快速启动

> [!TIP]
> 留空 `AUTH_TOKEN` 时，首次访问任意页面会自动进入初始化设密向导（口令以 `scrypt` 哈希持久化至 `/data/gateway`）；也可通过环境变量 `AUTH_TOKEN="<强口令>"` 直接预设初始口令。

### 方式一：`docker compose`（推荐）

#### 单文件快速部署（默认安全隔离模式，无需 `.env`）

保存为 `docker-compose.yml` 后执行 `docker compose up -d`：

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # 无桌面版改为 :headless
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

> 如需容器内以 **Root 权限** 启动（例如直接在终端执行 `apt` 装包、免宿主机权限冲突），请跳转至 **[进阶部署 · Root 权限启动容器编排](#root-权限启动容器编排)**。

<details>
<summary><b>展开全参数版 <code>docker-compose.yml</code></b>（免 <code>.env</code>，列出全部可调项）</summary>

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # 无桌面版改为 :headless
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
      PROXY_PORT: "3080"                  # 统一对外端口（WebUI / Admin / VNC 共用）
      AUTH_TOKEN: ""                      # 留空首次打开走设密向导；填写则作为初始口令
      SESSION_SECRET: ""                  # 留空自动生成随机签名密钥并持久化
      ADMIN_PATH: "/admin"                # 管理后台路径（登录后可免重启热改）
      VNC_PATH: "/vnc"                    # 虚拟桌面路径（登录后可免重启热改）
      ENVIRONMENT_LABEL: "T3 Code Docker" # 实例显示名称
      DEFAULT_LOCALE: "zh-CN"             # 默认语言: zh-CN | en-US
      RELEASE_CHANNEL: "stable"           # 更新通道: stable | nightly
      RELEASE_BASE_URL: ""                # 可选: 自定义 T3 发行版下载镜像源
      LINKED_UPDATE_SNAPSHOT_MODE: ""     # 联动自更新前快照策略: none（默认）| config | full
      MAX_RETAINED_VERSIONS: ""           # 本地历史版本保留上限（留空默认 3，0 不限制）
      SESSION_AUTO_PRUNE_DAYS: ""         # 闲置 T3 客户端会话自动清理天数（留空默认 0 关闭，支持 1~365）
      DISK_AUTO_CLEANUP_ENABLED: ""       # 定时磁盘自动清理（留空默认 false 关闭，仅清理 6 个安全类别）
      DISK_AUTO_CLEANUP_INTERVAL_HOURS: "" # 定时磁盘清理间隔小时数（留空默认 24，支持 6~720）
      DISK_SNAPSHOT_KEEP_COUNT: ""        # 快照清理保留最新份数（留空默认 2，支持 1~50）
      DISK_SCRATCH_MIN_AGE_DAYS: ""       # 保护近 N 天 Antigravity brain/*/scratch（留空默认 1，支持 1~365）
      DISK_LOG_MIN_AGE_DAYS: ""           # 保护近 N 天 Provider & ACP 日志（留空默认 7，支持 1~365）
      DISK_AUTO_CLEANUP_SNAPSHOTS: ""     # 定时自动清理是否同时裁剪旧快照（留空默认 false 关闭）
      PUID: "1000"                        # 工作用户 coder 的 UID（设为 0 可切换 Root 身份）
      PGID: "1000"                        # 工作用户 coder 的 GID（设为 0 可切换 Root 身份）
      TZ: "Asia/Shanghai"
      T3_PREINSTALL: "core"               # 预装 Agent CLI: core | all | none
      DESKTOP_WIDTH: "1920"               # VNC 默认宽（仅 :latest）
      DESKTOP_HEIGHT: "1080"              # VNC 默认高（仅 :latest）
      DESKTOP_IDLE_MINUTES: "30"          # VNC 空闲自动休眠分钟数（0 禁用）
      TRUST_PROXY: "0"                    # 反代后方设为 "1"
      PUBLIC_URL: ""                      # 公网访问地址，如 https://t3.example.com
      CLIENT_IP_HEADER: ""                # 可选: TRUST_PROXY=1 时的真实 IP 头 (auto|x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip)
      TRUSTED_PROXIES: ""                 # 可选: 可信反代 IP/CIDR（逗号分隔；留空默认回环 + RFC1918/ULA 私有网桥）
      ALLOW_PUBLIC_WEBHOOKS: ""           # 留空由后台开关控制；设为 "1" 强制放行 /api/hooks/*
      ALLOW_GUEST_SHARING: ""             # 留空由后台开关控制；设为 "1" 强制放行 /api/guest/* 等访客分享
      ALLOW_EXTERNAL_MCP: ""              # 留空由后台开关控制；设为 "1" 强制放行 /mcp 与 OAuth 2.1 远程 Agent 接入
      ALLOW_NATIVE_CLIENT_PASSTHROUGH: "" # 留空由后台开关控制；设为 "1" 放行 T3 Desktop/Mobile/Linked Environments 直连（保留 Admin/VNC 口令门禁）
      IP_ACCESS_ENABLED: ""               # 留空由后台开关控制；设为 "false" 可作自锁应急恢复覆盖
      IP_WHITELIST_SCOPE: ""              # 白名单范围: all（默认全路由）| passthrough（仅直通路由；黑名单始终全局）
      IP_ALLOWLIST: ""                    # 允许的 IPv4/IPv6/CIDR（逗号分隔，如 192.168.1.0/24,100.64.0.0/10）
      IP_DENYLIST: ""                     # 拒绝的 IPv4/IPv6/CIDR（逗号分隔，优先于白名单执行）
      DISABLE_TELEMETRY: ""               # 默认已关闭遥测；留空由后台控制，设为 "0" 可开启
      HTTP_PROXY: ""
      HTTPS_PROXY: ""
      ALL_PROXY: ""
      NO_PROXY: "localhost,127.0.0.1,::1"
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
      - ./data/gateway:/data/gateway      # 网关凭据与配置 (0700 隔离)
      - ./data/t3:/data/t3                # T3 数据与多版本缓存
      - ./data/providers:/data/providers  # Agent CLI 与 mise 工具链
      - ./data/home:/home/coder           # Agent 登录态 (~/.claude, ~/.codex 等)
      - ./data/snapshots:/data/snapshots  # 快照归档目录
      - ./workspace:/workspace            # 代码研发工作区
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
```

</details>

#### 克隆仓库部署

仓库根目录提供两套编排文件：

| 编排文件 | 对应变体 |
|---|---|
| [`docker-compose.yml`](docker-compose.yml) | 完整桌面版 `:latest` |
| [`docker-compose.headless.yml`](docker-compose.headless.yml) | 无桌面满血研发版 `:headless` |

```bash
git clone https://github.com/misaka-link/t3code-docker.git
cd t3code-docker
cp .env.example .env

# 启动默认完整版（含按需休眠 VNC 桌面与有头浏览器）
docker compose up -d

# 或启动无桌面满血研发版
docker compose -f docker-compose.headless.yml up -d
```

### 方式二：`docker run`

**完整桌面版**（`:latest`）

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

<details>
<summary><b>无桌面版</b>（<code>:headless</code> / <code>:slim</code>）· amd64 / arm64 双架构</summary>

```bash
docker run -d \
  --name t3code-headless \
  --hostname t3code-headless \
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
  ghcr.io/misaka-link/t3code-docker:headless
```

</details>

### 访问入口

| 入口 | 地址 | 说明 |
|---|---|---|
| T3 Code Web 工作区 | `http://<主机IP>:3080/` | 官方 T3 Code Web 交互界面 |
| Web Admin 控制台 | `http://<主机IP>:3080/admin` | 核心状态、版本更新、T3 Connect、Providers、快照、存储与清理及安全设置 |
| 首次初始化设密 | `http://<主机IP>:3080/` 或 `/admin` | 未设置 `AUTH_TOKEN` 时自动进入初始化向导 |
| 按需 VNC 虚拟桌面 | `http://<主机IP>:3080/vnc` | 仅 `:latest` 完整版可用，`:headless` 下返回 `404` |

---

## 环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | 单一统一对外监听端口与绑定地址（WebUI、Admin 与 VNC 共用） |
| `AUTH_TOKEN` | *(空)* | 初始访问口令；留空则首次访问进入设密向导，读取后立即从网关内存 env 销毁 |
| `SESSION_SECRET` | *(留空自动生成)* | 网关管理员 Cookie 签名密钥，持久化保存于 `/data/gateway` |
| `ADMIN_PATH` | `/admin` | 管理控制台路径（支持后台免重启热修改，内置 `RESERVED_ROUTE_PREFIXES` 冲突保护，含上游 `T3 Code Wrapped` 路由 `/wrapped` 等） |
| `VNC_PATH` | `/vnc` | 虚拟桌面路径（支持后台免重启热修改，仅 `:latest` 生效） |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | T3 环境实例显示名称（亦兼容 `T3CODE_ENVIRONMENT_LABEL`） |
| `DEFAULT_LOCALE` | `zh-CN` | 首次启动默认界面语言（`zh-CN` / `en-US`） |
| `RELEASE_CHANNEL` | `stable` | 默认 T3 Code 更新检测通道（`stable` / `nightly`） |
| `RELEASE_BASE_URL` | *(空)* | 可选自定义 T3 发行版镜像源（亦兼容 `T3CODE_RELEASE_BASE_URL`，同时作用于网关版本中心与客户端联动自更新） |
| `LINKED_UPDATE_SNAPSHOT_MODE` | `none` | 联动自更新前是否额外保存 `/data/snapshots` 归档：`none`（默认不备份）/ `config`（轻量配置）/ `full`（全量含会话库），亦可在后台热修改 |
| `MAX_RETAINED_VERSIONS` | `3` | 本地已安装版本槽位最多保留数量（默认保留最新 `3` 个版本，`0` 表示不限制，自动淘汰最旧非激活版本且始终保留当前激活版本；留空由管理后台热修改） |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(关闭)* | 长期闲置 T3 客户端会话自动清理阈值天数（支持 `1~365`，`0` 为关闭；每 6 小时巡检并在开启或下调阈值时立即清理，始终保留在线会话、T3 Connect 设备与 VNC Desktop；留空由管理后台热修改） |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(关闭)* | 开启后台周期性安全磁盘自动清理（仅清理 6 类安全目标：包/工具缓存、更新临时文件、Codex 备份、旧受管工具、过期 Antigravity scratch 与轮转日志，不触碰 V8/浏览器缓存；留空由管理后台「存储与清理」热修改） |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | 自动磁盘清理巡检间隔小时数（支持 `6~720`，留空由管理后台热修改） |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | 清理旧快照时保留的最新归档数量（自动清理支持 `1~50`，手动清理支持 `0~50`，留空由管理后台热修改） |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | 保护最近 N 天内修改过的 Antigravity `brain/*/scratch` 临时目录（支持 `1~365`，留空由管理后台热修改） |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | 保护最近 N 天内修改过的 Provider 与 ACP 轮转日志（支持 `1~365`，留空由管理后台热修改） |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(关闭)* | 定时自动清理时是否同步按 `DISK_SNAPSHOT_KEEP_COUNT` 裁剪超出上限的历史快照（留空由管理后台热修改） |
| `VERSIONS_MIN_FREE_MB` | `1536` | 安装新版本前最低剩余磁盘空间阈值（MB） |
| `PUID` / `PGID` | `1000` / `1000` | 工作平面 `coder` 用户 UID/GID；设为 `0` / `0` 即以 Root 身份运行工作平面 |
| `TZ` | `Asia/Shanghai` | 容器与日志时区 |
| `T3_PREINSTALL` | `core` | 首次启动自动安装至持久化卷的 Agent CLI（`core` / `all` / `none`） |
| `DESKTOP_WIDTH` / `DESKTOP_HEIGHT` | `1920` / `1080` | VNC 虚拟桌面默认分辨率（仅 `:latest` 生效） |
| `DESKTOP_IDLE_MINUTES` | `30` | VNC 无活跃连接自动休眠分钟数（`0` 为禁用自动休眠） |
| `TRUST_PROXY` | `0` | 部署于 Nginx / Caddy / Cloudflare Tunnel 等可信反代后方时设为 `1`（配合 `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` 解析真实客户端 IP） |
| `PUBLIC_URL` | *(空)* | 外部公网基准 URL（如 `https://t3.example.com`，用于外部配对链接与 Origin 校验） |
| `CLIENT_IP_HEADER` | *(留空，默认 `auto`)* | `TRUST_PROXY=true` 时提取真实客户端 IP 的来源头（`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`），内置右向左逐跳剥离与可信对端防伪造 |
| `TRUSTED_PROXIES` | *(留空)* | 逗号分隔的可信反代 IP/CIDR 列表（仅 `TRUST_PROXY=true` 生效）；留空默认信任回环地址及 RFC1918/ULA 私有网桥，并在控制台展示实时检测到的客户端 IP 诊断 |
| `ALLOW_PUBLIC_WEBHOOKS` | *(留空，默认关闭)* | 留空由管理后台开关控制；设为 `1` 强制放行 `/api/hooks/:hookId/:token` 外部 Webhook 回调（由 T3 独立令牌鉴权） |
| `ALLOW_GUEST_SHARING` | *(留空，默认关闭)* | 留空由管理后台开关控制；设为 `1` 强制放行 `/api/guest/*`、`/guest/*` 与 `/share/*` 访客分享入口（由 T3 分享令牌鉴权） |
| `ALLOW_EXTERNAL_MCP` | *(留空，默认关闭)* | 留空由管理后台开关控制；设为 `1` 强制放行 `/mcp`、`/.well-known/oauth-*` 与 `/oauth/mcp/*` 外部编码 Agent OAuth 2.1 远程 MCP 接入（浏览器审批页 `/connect-agent` 仍受网关口令保护） |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(留空，默认关闭)* | 留空由管理后台开关控制；开启后放行 T3 Desktop（`Add route`）、T3 Mobile、`app.t3.codes` 与联动环境（`Peer Links`）经局域网、Tailscale 或受信任 HTTPS 反代直连 HTTP API 与 WebSocket（`/ws`、`/ws/voice`、`/api/preview/tunnel`、`/api/preview-stream/ws`），自动剥离跨源 Cookie 防御 CSWSH；管理后台（`adminPath`）、`vncPath` 与 `/_t3gw/*` 始终受网关口令保护 |
| `IP_ACCESS_ENABLED` | *(留空，默认关闭)* | 留空由管理后台开关控制；启用网关级 IPv4/IPv6/CIDR 白名单与黑名单（同时作用于 HTTP 与 WebSocket，内置服务端防自锁 `SELF_LOCKOUT_PREVENTED` 与回环保护）；若误配被锁死，显式设为 `false` 重启容器即可应急解锁 |
| `IP_WHITELIST_SCOPE` | *(留空，默认 `all`)* | 白名单作用范围：`all` 对全路由生效，`passthrough` 仅对免网关口令直通路由生效（黑名单始终全局优先执行） |
| `IP_ALLOWLIST` | *(留空)* | 逗号分隔的允许 IPv4/IPv6/CIDR 列表（如 `192.168.1.0/24,100.64.0.0/10`）；留空由管理后台持久化管理 |
| `IP_DENYLIST` | *(留空)* | 逗号分隔的拒绝 IPv4/IPv6/CIDR 列表；始终先于白名单匹配拒绝 |
| `DISABLE_TELEMETRY` | `true` *(默认关闭遥测)* | 默认通过 `T3CODE_TELEMETRY_TIER=off` 关闭 T3 与 Antigravity 遥测；留空由后台开关控制，设为 `0`（或后台开启）即可解锁 T3 原生三档遥测（`Off` / `Minimal` / `Full`），设为 `1` 强制关闭（也可通过 `DISABLE_T3_TELEMETRY` / `DISABLE_ANTIGRAVITY_TELEMETRY` 单独控制） |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | *(空)* | 工作平面出站网络代理（仅注入工作平面，与网关凭据隔离） |
| `NO_PROXY` | `localhost,127.0.0.1,::1` | 免代理直连白名单 |

完整模板见 [`.env.example`](.env.example)。

---

## 进阶部署

### Root 权限启动容器编排

默认编排出于最小权限原则，将工作平面降权为 `PUID=1000` / `PGID=1000`，并通过 `cap_drop: [ALL]` 与 `no-new-privileges:true` 收窄容器能力。若你需要在容器终端内直接执行 `apt install`、操作特权端口、或希望宿主机挂载卷统一按 `root` 读写，可按需选择以下两种 Root 编排方式。

#### 方式 A：标准 Root 权限模式（推荐）

将 `PUID` / `PGID` 设为 `0`（[entrypoint.sh](docker/entrypoint.sh) 通过 `usermod -o` / `groupmod -o` 将工作用户 `coder` 映射至 UID/GID `0`），并**移除 `security_opt`、`cap_drop`、`cap_add` 限制**以恢复 Docker 默认完整容器 Root 能力：

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # 无桌面版改为 :headless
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
      DEFAULT_LOCALE: "zh-CN"
      RELEASE_CHANNEL: "stable"
      PUID: "0"
      PGID: "0"
      TZ: "Asia/Shanghai"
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
<summary><b>展开对应的 <code>docker run</code> Root 权限启动命令</b></summary>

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
  -e TZ=Asia/Shanghai \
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

<sub>无桌面版将镜像标签替换为 `ghcr.io/misaka-link/t3code-docker:headless` 即可。</sub>

</details>

#### 方式 B：特权 Root 模式（`privileged: true`）

仅在容器内需要执行挂载文件系统（`mount`）、修改网络栈/防火墙（`iptables`）或运行特权守护进程等内核级操作时启用。若仅需部分能力，建议优先用细粒度 `cap_add`（如 `NET_ADMIN`、`SYS_ADMIN`）替代全局 `privileged: true`：

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # 无桌面版改为 :headless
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
      TZ: "Asia/Shanghai"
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
> **启用 Root 权限启动前的风险提示**：
> 1. **网关凭据隔离失效**：`/data/gateway`（口令哈希与会话密钥）和 `/data/snapshots` 原本依靠 `root:root (0700)` 权限与 `coder` 隔离；设为 `PUID=0` 后，工作平面内的终端与 AI Agent 同样拥有 UID 0，可直接读写上述目录。
> 2. **宿主机文件属主变更**：挂载目录 `./workspace` 与 `./data/*` 下新产生的文件在宿主机上属主均为 `root:root`。
> 3. **部分 Agent CLI 限制**：例如 Claude Code 在 UID `0`（root）身份下会主动拒绝启用 `--dangerously-skip-permissions` 参数。

### 反向代理与公网域名部署

当部署在 Nginx、Caddy 或 Cloudflare Tunnel 后方时，在环境变量中启用：

```yaml
    environment:
      TRUST_PROXY: "1"
      PUBLIC_URL: "https://t3.example.com"
      # 可选：精准指定真实 IP 头与可信反代 CIDR（留空采用 auto + 回环/私有网桥）
      CLIENT_IP_HEADER: ""
      TRUSTED_PROXIES: ""
```

同时确保反向代理已透传 `Host`、`X-Forwarded-For`、`X-Forwarded-Proto` 请求头，并开启 **WebSocket 升级转发**（`Upgrade` / `Connection`），以支持 T3 Code 实时会话与 `/vnc` 虚拟桌面连接。如需让 T3 Desktop（`Add route`）、T3 Mobile、`app.t3.codes` 或联动环境（`Peer Links`）经局域网 / Tailscale / 受信任 HTTPS 直连，可在管理后台开启 **原生客户端直通**（或设置 `ALLOW_NATIVE_CLIENT_PASSTHROUGH=1`），并可搭配网关级 **IP 白名单 / 黑名单**（误配自锁时设置 `IP_ACCESS_ENABLED=false` 重启即可应急解锁）。

### ARM64 主机

`:latest` 与 `:headless` 均提供原生 `linux/amd64` + `linux/arm64` 双架构 Manifest，适用于 Apple Silicon、树莓派、Oracle ARM 等设备：

```bash
docker image inspect ghcr.io/misaka-link/t3code-docker:latest -f '{{.Architecture}}'
docker run --rm ghcr.io/misaka-link/t3code-docker:latest node -p process.arch
```

---

## 本地开发

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

更多底层安全边界、防重签协议状态机与子系统模块设计请查阅：**[系统架构与工程规划设计书 (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)**。

---

## 致谢

本项目在容器化架构设计与文档规范上参考了以下开源项目：

- [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker)
