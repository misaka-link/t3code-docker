# t3code-docker 系统架构与工程规划设计书

> **文档状态**：V1.0 定稿基线  
> **核心定位**：专为官方 [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) 打造的生产级自托管容器套件——提供 **1:1 官方同源视觉风格的统一安全网关、零侵入官方原版热更新与回滚、T3 Connect 可视化管控、按需休眠 VNC 桌面版双端共生，以及 100% 满血零阉割的多语言研发底座**。

---

## 目录

1. [设计背景与四大工程铁律](#1-设计背景与四大工程铁律)
2. [整体系统拓扑与安全隔离模型](#2-整体系统拓扑与安全隔离模型)
3. [单端口动态路由与防重签鉴权架构](#3-单端口动态路由与防重签鉴权架构)
4. [六大核心业务子系统详细设计](#4-六大核心业务子系统详细设计)
5. [前端视觉规范与多语言国际化 (i18n)](#5-前端视觉规范与多语言国际化-i18n)
6. [Docker 多阶段镜像与持久化卷规范](#6-docker-多阶段镜像与持久化卷规范)
7. [Monorepo 目录蓝图与模块边界](#7-monorepo-目录蓝图与模块边界)
8. [网关内部 API 契约总览](#8-网关内部-api-契约总览)
9. [分阶段实施路线图与质量门禁](#9-分阶段实施路线图与质量门禁)

---

## 1. 设计背景与四大工程铁律

在吸取 `deepseek-harness-docker` 与社区同类项目（如 `dizys/t3code-docker`）的正反两面经验后，本项目确立以下 **四条不可妥协的工程红线**：

| 历史痛点与反模式 | `t3code-docker` 工程铁律 |
| :--- | :--- |
| **无类型巨石代码**：单文件近百 KB 的裸 JS/CJS 与近 300 KB 的手搓单文件 HTML/CSS，状态散落全局变量，极易回归崩坏 | **铁律一：100% TypeScript 强类型工程化**<br>全仓启用 `strict: true`、`noUncheckedIndexedAccess: true`；后端模块化拆分、前端采用 React 19 + Tailwind v4 组件化开发，单文件职责单一（常规 ≤ 300 行）。 |
| **脆弱的上游魔改补丁**：用正则硬改压缩后的 JS Bundle，或每小时拉上游源码打补丁重编译，上游一发版即崩 | **铁律二：100% 零侵入官方原版产物（Zero Monkey-Patching）**<br>直接运行官方发布的原版二进制/包并校验官方 `SHA256SUMS`；所有增强能力严格通过反向代理层与 T3 官方 CLI / HTTP 控制面实现。 |
| **精简版阉割研发工具链**：为了压缩体积砍掉 `gh`、编译器或运行库，导致 Agent 在容器内编译项目频频报错 | **铁律三：满血研发底座零阉割**<br>`:latest` 与 `:headless`（`:slim`）共享 **100% 完全一致的满血编译与研发底座**；全局唯一变体差异仅为 `capabilities.desktopSupported`（是否搭载虚拟桌面与有头 GUI 软件）。 |
| **版本号分裂与野生测试脚本**：多处手写版本号漏改导致误报更新，几十个零散脚本难以维护 | **铁律四：单一真源与契约驱动**<br>根 `package.json` 为唯一工程版本真源；`@t3-docker/shared` 通过 Zod 统一定义环境变量、持久化配置与前后端 API 契约；统一使用 Vitest 自动化测试套件。 |

---

## 2. 整体系统拓扑与安全隔离模型

### 2.1 容器内进程与权限拓扑图

AI 编码容器内的 Agent 具备终端命令执行权限，若网关与 Agent 共享同一用户或环境变量，极易引发机密泄露与项目环境污染。本项目采用 **双 UID 内核级权限分离 + 子进程环境净化器** 架构：

```mermaid
flowchart TB
    Client["外部浏览器 / 手机或桌面客户端"] -->|HTTP & WebSocket :3080| Gateway

    subgraph Container["Docker Container (PID 1: tini)"]
        Entry["entrypoint.sh (初始化卷属主后立即移交)"] --> Gateway

        subgraph ControlPlane["控制平面 (User: root, uid=0 / 裁剪最小 Capabilities)"]
            Gateway["Fastify 统一安全网关 (:3080)"]
            GWStore[("/data/gateway\n权限 0700 (Agent 物理不可读)\n口令哈希 / Session 密钥 / 网关配置")]
            Gateway --- GWStore
        end

        subgraph WorkPlane["工作平面 (User: coder, uid=1000 / PUID:PGID)"]
            T3Server["T3ProcessSupervisor\nt3 serve (127.0.0.1:3773)\n纯净无头环境变量"]
            Agents["Claude / Codex / OpenCode / 终端\n工作目录: /workspace"]
            Desktop["DesktopSupervisor (默认休眠 0 内存)\nXvfb :99 + openbox + x11vnc + websockify\nT3 Desktop (客户端挂载模式) + Chromium"]

            T3Server --> Agents
            Desktop -.->|"共享连接 127.0.0.1:3773\n(localEnvironmentEnabled: false)"| T3Server
        end

        Gateway -->|"gosu coder + EnvSanitizer"| T3Server
        Gateway -->|"按需唤醒 + 局部注入 DISPLAY=:99"| Desktop
    end
```

### 2.2 六大全局污染与越权风险硬隔离规则

1. **严禁全局设置 `NODE_ENV=production`**：
   - 网关自身运行模式统一使用私有变量 `T3GW_RUNTIME_MODE=production`；派生 `t3 serve` 前由 `EnvSanitizer` 剥离所有 `T3GW_*` 变量并确保 `NODE_ENV` 未定义，防止用户在 `/workspace` 执行 `npm/pnpm install` 时静默漏装 `devDependencies`。
2. **严禁泄漏 `ELECTRON_RUN_AS_NODE`**：
   - 在 Full 镜像复用桌面包内置 `server.asar` 启动 `t3 serve` 时，通过轻量引导脚本在加载入口前立即执行 `delete process.env.ELECTRON_RUN_AS_NODE` 与 `delete process.env.T3CODE_DESKTOP_CLI_LAUNCHER`，杜绝污染用户在工作区内开发的 Electron / Playwright 项目。
3. **严禁全局设置 `DISPLAY` 与未受控的 `DBUS_SESSION_BUS_ADDRESS`**：
   - 默认无头态下所有终端与 `t3 serve` 均无 `DISPLAY` 变量，避免 `git`、`ssh`、`gh` 在桌面休眠时因尝试连接 `:99` X11 Server 而阻塞报错；仅在 `DesktopSupervisor` 唤醒桌面子进程组时局部注入 `DISPLAY=:99`。
   - `headless` 变体不安装 D-Bus / `gnome-keyring` 且完全剥离 `DBUS_SESSION_BUS_ADDRESS`；`full` 变体则移除 `dbus-x11`（彻底消除 `dbus-launch` 按次 autolaunch 导致的 `dbus-daemon` / `gnome-keyring-daemon` 孤儿进程泄漏），改由网关 `SecretServiceSupervisor` 在 `0700` 私有目录 `/run/t3-dbus/bus` 托管唯一 Session `dbus-daemon --nofork` 进程组（按需激活唯一 `gnome-keyring-daemon` 并使用 `dbus-send` 幂等解锁），显式注入给 `t3 serve` 与 VNC 桌面，桌面休眠不再误杀共享总线，同时在启动前对 `login.keyring` 执行无损追加以保护 `gh` 等已有凭据。
4. **网关机密物理隔离（防 Prompt Injection 窃密）**：
   - `AUTH_TOKEN`、`SESSION_SECRET` 在网关启动读取落盘后立即从内存 `process.env` 销毁；`/data/gateway` 属主锁死为 `root:root (0700)`，运行在 `coder (uid=1000)` 下的 AI Agent 在操作系统内核层面无权读取网关凭据或强杀网关进程；所有反代请求与内部 API 调用自动剥离 `t3gw_session` 管理员 Cookie。
5. **四层包路径解耦（防全局包升级互踩）**：
   - `/opt/t3-gateway`：网关只读程序目录；
   - `/data/t3/runtime/versions/<ver>`：T3 官方自包含版本槽位；
   - `/data/providers` & `/data/toolchains/mise`：后台受管安装的 Agent CLI 与多语言工具链；
   - `/home/coder/.local` & `/workspace`：用户与 Agent 自由支配空间。
6. **宿主机边界与同卷原子操作**：
   - 默认开启 `no-new-privileges:true`、不挂载 `/var/run/docker.sock`、配置 `shm_size: 1gb` 与 `stop_grace_period: 45s`；
   - 所有大体积版本下载、解压与快照打包统一在同数据卷下的 `/data/t3/.staging` 进行，禁止使用内存盘 `/tmp`，确保防 OOM 且 `rename` 为同文件系统原子操作。

---

## 3. 单端口动态路由与防重签鉴权架构

### 3.1 动态路径与固定内部命名空间设计

对外仅暴露单一端口（默认 `3080`），同时支持环境变量与后台**免重编译热修改路径**：

| 路由空间 | 默认值 | 配置方式 | 职责说明 |
| :--- | :--- | :--- | :--- |
| **网关内部固定端点** | `/_t3gw/*` | 系统保留常量 | 承载控制台静态资源 `/_t3gw/assets/*`、网关 REST/SSE API `/_t3gw/api/*`、登录与初始化接口。**因内部 API 前缀固定，用户在后台任意热修改 `/admin` 路径均无需重新构建前端静态包**。 |
| **管理控制台入口** | `/admin` | `ADMIN_PATH` 或后台设置 | 渲染 T3 风格管理控制台 SPA（未认证跳登录页，未初始化跳引导页）。 |
| **虚拟桌面入口** | `/vnc` | `VNC_PATH` 或后台设置 | Full 镜像下：若桌面休眠则展示唤醒页并触发启动，运行中则反代至回环 `noVNC/websockify`（带静态资源版本前缀防缓存）；Headless 镜像下硬阻断返回 `404`。 |
| **主工作区（兜底）** | `/` 及其余路径 | 原生保持 | 通过网关会话校验后，全双工反向代理（HTTP + WebSocket Upgrade，`keepAliveTimeout: 95s` / `headersTimeout: 100s`）至 `127.0.0.1:3773`（T3 Code 官方 WebUI），并精确归一化 Docker 网桥回环与 Tailscale Serve 的 `X-Forwarded-For` 以完整放行直连 **2 GiB 大附件流式上传**。此外支持按需开启四类细粒度直通门禁：`allowPublicWebhooks`（`/api/hooks/*`）、`allowGuestSharing`（`/api/guest/*`、`/guest/*`、`/share/*`）、**`allowExternalMcp` / `ALLOW_EXTERNAL_MCP`**（放行外部 Agent OAuth 2.1 远程 MCP 端点 `/mcp`、`/.well-known/oauth-*`、`/oauth/mcp/*`，同时强制保留 `/connect-agent` 浏览器审批页在网关会话保护之下）以及 **`allowNativeClientPassthrough` / `ALLOW_NATIVE_CLIENT_PASSTHROUGH`**（默认关闭；放行 T3 Desktop `Add route`、T3 Mobile、`app.t3.codes` 与联动环境 `Peer Links` 经局域网、Tailscale 或受信任 HTTPS 反代直连 HTTP API 与 WebSocket `/ws`、`/ws/voice`、`/api/preview/tunnel`、`/api/preview-stream/ws`，并自动剥离跨源 Cookie 防御 CSWSH，同时始终将 `adminPath`、`vncPath` 与 `/_t3gw/*` 严格锁死在网关口令认证之后）。 |

> [!IMPORTANT]
> **保留路由冲突校验（`RESERVED_ROUTE_PREFIXES`）**：Zod 配置校验器禁止将 `ADMIN_PATH` 或 `VNC_PATH` 设置为 `/`、`/pair`、`/api`、`/mcp`、`/.well-known`、`/assets`、`/_t3gw`、`/ws`、`/oauth`、`/settings`、`/guest`、`/share`、`/connect`、`/connect-agent`、`/approve-agent`、`/welcome`、`/wrapped`（上游 `T3 Code Wrapped`）、`/threads`、`/projects`、`/workflows`、`/issues`、`/pull-requests`、`/usage`、`/draft`、`/linked`、`/new` 或两者相同的值，防止遮蔽 T3 Code WebUI 核心路由。

### 3.2 `T3AuthBridge` 零重复签发（幂等配对与会话复用）

T3 Code Server 原生采用「一次性配对码换取 30 天自动滑动续期会话」机制（浏览器存 `t3_session_<port>_<hash>` Cookie，桌面客户端存 `saved-environments.json` + DPoP 密钥）。全局唯一收口的 `T3AuthBridge` 通过四道幂等锁彻底杜绝重复签发与僵尸会话堆积：

```mermaid
sequenceDiagram
    participant Browser as "外部浏览器"
    participant GW as "Gateway (T3AuthBridge)"
    participant T3 as "t3 serve (127.0.0.1:3773)"

    Browser->>GW: GET / (顶层页面导航)
    GW->>GW: 1. 校验网关 Cookie (t3gw_session)
    alt 未完成首次设密 / 未登录网关
        GW-->>Browser: 302 跳转初始化页或网关登录页
    else 已通过网关认证
        GW->>GW: 2. 检查请求 Cookie 是否含有效 t3_session_<port>_<hash>
        alt 已持有有效 T3 原生会话 (99% 日常请求)
            GW->>T3: 直接透传反代 (0 次签发, 0 次跳转)
            T3-->>Browser: 返回官方 T3 WebUI
        else 首次访问或 T3 Cookie 已失效
            GW->>GW: 3. Singleflight 互斥锁按 gwSessionId 查未消费 Token
            opt 无待消费 Token (且未触发 60s 防循环熔断)
                GW->>T3: t3 auth pairing create --label "gw-web" --ttl 2m --json
                T3-->>GW: 返回一次性 Pairing Token
            end
            GW-->>Browser: 302 跳转 /pair#token=<one-time-token>
            Browser->>T3: 完成原生配对并种下 30 天自动续期 t3_session_*
        end
    end
```

- **VNC 内置 T3 桌面版防重签**：`DesktopSupervisor` 拉起桌面版前检查 `saved-environments.json` 并调用 `t3 auth session list --json` 核验唯一标签 `gw-vnc-desktop`。只要会话有效即**零参数直接启动 `t3-code`**（自动复用本地 DPoP 持久会话，0 次签发）；仅在首次启动或会话被手动吊销时，先清理残留同名项再签发唯一一枚绑定凭据。
- **后台手动扫码配对防堆积**：后台点击「生成手机/外部桌面配对二维码」时，若已存在未过期未消费的手动配对码则直接复用并展示倒计时；点击「重新生成」时先自动 `revoke` 旧码再签新码。
- **改密联动清退**：管理员修改网关密码并勾选「清退所有已授权设备」时，联动吊销全部网关会话、全部未消费 Pairing Token，并支持一键吊销 T3 活跃外部会话。
- **活跃会话闲置生命周期管理**：控制台展示各客户端会话的在线态（`connected`）、闲置时长（优先按 `lastConnectedAt` 计算，从未连接则回退至 `createdAt`）及设备/浏览器/系统/IP 元数据；支持多选批量吊销、按天数一键清理离线闲置会话（自动保留在线与 T3 Connect 设备会话），以及通过 `SESSION_AUTO_PRUNE_DAYS`（默认 `0` 关闭，`1~365` 天，每 6 小时后台巡检且开启/下调时即时执行，始终保护在线会话、T3 Connect 设备与 `gw-vnc-desktop`）实现长期闲置会话自动清理。

### 3.3 统一真实客户端 IP 解析与网关级 IP 黑白名单

- **统一真实客户端 IP 解析（`TRUST_PROXY` / `CLIENT_IP_HEADER` / `TRUSTED_PROXIES`）**：
  - `TRUST_PROXY=false` 时忽略所有转发头，直接取 TCP 对端 IP 杜绝客户端伪造；
  - `TRUST_PROXY=true` 时仅在直接对端命中 `TRUSTED_PROXIES`（为空时默认信任回环地址与 RFC1918/ULA 私有网桥）才解析转发头，支持 `auto | x-forwarded-for | x-real-ip | cf-connecting-ip | true-client-ip`，对 `X-Forwarded-For` 实行**右向左逐跳剥离**可信代理，并在管理后台实时呈现检测到的客户端 IP 与来源诊断。
- **网关级 IP 访问控制（`IP_ACCESS_ENABLED` / `IP_WHITELIST_SCOPE` / `IP_ALLOWLIST` / `IP_DENYLIST`）**：
  - 同时覆盖所有 HTTP 请求与 WebSocket Upgrade 握手，支持 IPv4/IPv6 单地址与 CIDR 网段；
  - 严格采用**黑名单优先于白名单（Deny-First）**语义；`IP_WHITELIST_SCOPE=all`（默认）在全路由校验白名单，`passthrough` 仅在免网关认证直通路由校验白名单，而黑名单始终全局生效；
  - 内置回环保护（`alwaysAllowLoopback`）、服务端防自锁校验（若新规则会阻断当前管理员 IP 则拒绝保存并返回 `SELF_LOCKOUT_PREVENTED`），以及显式设置环境变量 `IP_ACCESS_ENABLED=false` 重启容器的应急恢复逃生通道。

---

## 4. 六大核心业务子系统详细设计

### 4.1 `T3ProcessSupervisor`（核心进程守护与 Protocol 4 联动状态机）
- **明确状态机**：`stopped` → `starting` → `healthy` → `restarting` | `updating` | `maintenance`（供快照还原与 `t3 doctor` 独占停服锁使用）→ `degraded`（异常崩溃指数退避自愈重启：`1s -> 2s -> 4s -> 10s`）。
- **Service Launcher Protocol 4 原生受管协议**：通过 Node IPC（fd 3）与 `T3_SERVICE_LAUNCHER_CONTEXT`（`protocol: 4`）托管 `t3 --mode web`，使上游原生暴露 `serverSelfUpdate: "boot-service"`（支持外部桌面/手机客户端一键 **Update everything** 联动升级），显式声明 `waitsForMigrations: true` 适配上游大库迁移与安全回滚预检（PR `#59972` / `#60715`，兼容至 `v0.1.19-nightly`），并支持 `migrating` 长耗时数据库迁移心跳续租（保障 >30 分钟大库 SQLite 升级不被启动超时误杀）。停服切换前先在旧服在线运行期间完成零停机在线 SQLite 试运行预备份（对齐 PR `#60023` / `#63498` / `#63687`，缩短切服停机窗口），权威状态文件 `/data/gateway/supervisor/service-state.json`（`0600`）与试运行 SQLite 备份在 `root` 控制平面物理隔离（基于 `node:sqlite` 独占锁与 WAL 折叠实现并发安全快照及原子回滚还原），同时向 `/data/t3/runtime/service-state.json` 镜像只读副本以保持上游热切换期间 T3 Connect 隧道不断连；新版完成迁移发送 `prepared` 后原子提交 `committed` 并立即原子销毁试运行 SQLite 临时备份（对齐上游 PR `#54316` 空间释放语义），若在提交前超时或崩溃则自动回滚数据库（同时将故障库转存为 `.retained` 保留副本防丢数据）与版本软链。
- **就绪与健康探针**：轮询 `GET http://127.0.0.1:3773/.well-known/t3/environment`，同步提取 `environmentId` 与精确的 `sessionCookieName`。
- **可观测性**：内置固定容量环形日志缓冲（RingBuffer 2000 行）+ `/_t3gw/api/supervisor/logs/stream` SSE 实时流推送；集成一键运行 `t3 doctor --fix` 数据库空间回收。

### 4.2 `VersionHubService`（官方原版热更新、双变体协同与秒级回滚）
- **双通道探测与缓存**：支持 `stable` 与 `nightly` 通道切换，查询 `pingdotgg/t3code` Releases（内置 ETag 与 10 分钟 TTL 缓存防 GitHub API 限流，支持配置 `RELEASE_BASE_URL` / `T3CODE_RELEASE_BASE_URL` 镜像加速源）。
- **统一版本槽位与防误删钉住机制**：
  - 所有版本统一存放于持久化卷 `/data/t3/runtime/versions/<version>/`（带 `.install-complete` 完整性校验印章）并通过 `/data/t3/runtime/current` 符号链接指向当前激活版本。
  - **Full 镜像**：下载 `T3-Code-<ver>-<arch>.deb`，校验官方 `latest-linux*.yml` / `nightly-linux*.yml` 中 `SHA-512` 后在 `/data/gateway/.staging`（`0700`）内使用 `dpkg-deb -x` 解包并同时生成 `t3-server-launcher` 与 `t3` 入口；当上游 `t3` 后台 `stageLatest()` 预拉取新版本 CLI 槽位或外部客户端触发 `selfUpdate` 时，协调器在后台不停旧服（零停机预阶段）自动将 CLI 槽位异步预补齐为完整 `.deb` 桌面+服务端槽位，确保正式切流零等待并在提交后自动同步重启 VNC 内的 T3 桌面客户端至新版本。
  - **Headless 镜像**：下载 `t3-<ver>-linux-<arch>.tar.gz`，校验官方 `SHA256SUMS` 后原子解包。
  - **`.gateway-pins` 防清理保护与可控历史版本保留策略**：网关在 `/data/t3/runtime/.gateway-pins/<ver>` 维护已安装槽位引用并登记至 `/data/t3/runtime/launchers`，防止上游后台 `pruneRuntimesOnStart` 误删用户在 `/admin` 保留的历史回滚版本；同时支持通过 `MAX_RETAINED_VERSIONS`（默认 `3`，`0` 表示不限制，亦可在控制台热修改）自动裁剪超出上限的最旧非激活版本（始终保留当前激活版本），并提供一键清理全部非激活历史版本接口（`POST /_t3gw/api/v1/versions/prune`）。
- **安全切换与失败自动回滚流水线**：
  1. 预检数据卷剩余空间（默认阈值 `≥ 1536 MB`）；
  2. 自动创建升级前轻量快照（记录原版本号与备份归档 ID）；
  3. 下载并校验 `SHA256SUMS`，原子移动至 `versions/<targetVer>`；
  4. 获取 Supervisor 切换锁，平滑停止旧版 `t3 serve`（若 VNC 桌面内开着 T3 桌面版客户端则平滑重启该窗口）；
  5. 原子切换 `current` 软链并拉起新版 `t3 serve`；
  6. **健康探针验收与实时任务日志流**：版本下载、切换及跨端联动 `selfUpdate` 全链路推送 SSE 实时任务日志（控制台 `TaskDrawer` 实时呈现进度与诊断）；若新版在超时内连续崩溃或未通过探针（`migrating` 迁移心跳期间自动续期），**自动将 `current` 切回原版本、原子回滚 SQLite 并重新拉起服务**。

### 4.3 `DesktopSupervisor`（按需休眠虚拟桌面、双端共生与浏览器语言同步）
- **能力硬边界**：由构建期烘焙的只读环境变量 `T3GW_VARIANT=full|headless` 派生唯一能力布尔值 `capabilities.desktopSupported`。`headless` 变体装配零开销 Stub。
- **默认零内存休眠**：容器启动后默认处于 `hibernated` 态（不启动 `Xvfb`、`x11vnc`、窗口管理器或任何浏览器进程，占 0 MB 内存）。
- **一键启停与双端无缝共生**：
  - 在后台点击「启动桌面」或打开 `/vnc` 时，创建独立进程组依次启动：`Xvfb :99`（支持后台动态设置 `1920x1080` / `2560x1440` / 自定义分辨率）→ `openbox` → `x11vnc -localhost` → `websockify/noVNC`。
  - 拉起 **T3 Desktop** 前，原子确保 `$T3CODE_HOME/userdata/desktop-settings.json` 中 `"localEnvironmentEnabled": false`，携带 `--no-sandbox --disable-dev-shm-usage --password-store=basic` 启动，**直接连接已在后台运行的 `127.0.0.1:3773` 后端**——WebUI 与桌面版实时同步，关闭桌面仅杀桌面进程组 `-PGID`，绝不打断运行中的 Agent 任务。
  - 桌面内同时配备有头 **Chromium 浏览器** 快捷入口，供 Claude / Codex / Google / Antigravity 等强制 `http://localhost:<port>/callback` 的 OAuth 授权在容器本机一键闭环。
- **浏览器与 Electron 多语言精确同步（根治 Linux `LANGUAGE` 环境变量压制 `--lang` 问题）**：
  - **历史痛点规避**：在 Debian/Linux 下，一是不装 `chromium-l10n` 会导致仅剩英文 `en-US.pak` 使 `--lang` 完全失效；二是 Glibc/GTK 下环境变量优先级为 `LANGUAGE > LC_ALL > LANG > --lang`，若容器写死全局 `LC_ALL` 或 `LANGUAGE`，浏览器 UI 语言将无法随设置切换。
  - **统一 `BrowserLocaleResolver` 三件套注入**：
    1. 镜像预生成 `C.UTF-8`、`zh_CN.UTF-8`、`en_US.UTF-8`、`sv_SE.UTF-8` 等 13 套完整系统 UTF-8 Locale，**严禁在全局锁死 `LC_ALL` 与 `LANGUAGE`**；Full 镜像内置 `chromium-l10n` 并保留与官方客户端 1:1 对齐的全部 13 套语言 `.pak` 包（含 `sv.pak`）；
    2. 解析优先级：`桌面显式语言覆盖` > `T3 客户端语言偏好` > `网关当前激活语言 (默认 zh-CN)`；
    3. 启动有头 Chromium 与 T3 Desktop 子进程时，同步注入：**① 命令行 `--lang=<bcp47>`（置于 URL 之前）**、**② `--accept-lang=<bcp47>,<primary>`（同步网页 `Accept-Language` 与 `navigator.languages`）**、**③ 子进程局部环境变量 `LANG=<posix>.UTF-8` 与 `LANGUAGE=<posix>:<primary>`**；后台切换语言时若桌面运行中支持平滑重启桌面同步 UI 语言。
- **智能空闲休眠**：实时追踪 `/vnc` 的活跃 WebSocket 连接数与有头浏览器 MCP 活动时间戳；当空闲超过设定阈值（默认 30 分钟，支持调整或设为 `0` 常驻）自动优雅休眠回收全部 GUI 内存。

### 4.4 双轨浏览器架构：无头浏览器 vs 有头桌面浏览器（100% 标准 MCP、零注入）

不同于 `deepseek-harness-docker` 需要编写私有插件与前端注入，T3 Code 全系 Agent（Claude Code、Codex、OpenCode、Antigravity、Cursor 等）均原生支持标准 **MCP (Model Context Protocol)**。本项目采用 **「无头 + 有头」双轨纯 MCP 架构，对 T3 Code 100% 零代码注入**：

| 维度 | 轨道一：无头浏览器 (Headless Browser) | 轨道二：有头桌面浏览器 (Headed Desktop Browser) |
| :--- | :--- | :--- |
| **适用镜像** | `:latest` 与 `:headless` **100% 全支持** | 仅 `:latest`（Full 镜像，默认休眠 0 内存） |
| **底层内核** | T3 官方 `ServerBrowser` 自管理的 `chrome-headless-shell`（原生支持 `linux64` 与 `linux-arm64`，自动持久化至 `$T3CODE_HOME/tools/`） | VNC 虚拟桌面内的真实有头 `/usr/bin/chromium`（监听回环 CDP `127.0.0.1:9222`） |
| **Agent 调用协议** | **① T3 官方内置 MCP (`t3-code`: `preview_*` / `html_render`)** 开箱即用<br>**② 可选一键注册标准无头 `@playwright/mcp`** | **标准 MCP 服务 (`@t3-docker/desktop-browser-mcp`)**<br>底层通过 Playwright/CDP 桥接 `127.0.0.1:9222`，一键注册至各 Agent 原生 MCP 配置 |
| **核心运行机制** | 共享底座 `base-dev` 精确预装官方 `PreviewBrowserHost.ts` 要求的 17 个 Debian `t64` 系统库（`libnss3`、`libgbm1`、`libasound2t64` 等），并向 `t3 serve` 传入官方支持的 `T3CODE_SERVER_BROWSER_SANDBOX=0`；后台提供「预热下载无头内核」按钮防止慢网首次 60s 调用超时 | **按需自动唤醒 + 人机同屏接管**：当 Agent 调用该有头 MCP 工具时，若 `DesktopSupervisor` 处于休眠态，MCP 桥接器自动通知网关 **1~2 秒内拉起 VNC 与有头 Chromium** 并刷新休眠计时器；遇到登录/验证码时用户可随时打开 `/vnc` 鼠标人工接管，完成后 Agent 无缝继续执行 |

### 4.5 `T3ConnectService`（控制台原生管控 T3 Connect 开关）
针对自托管域名下官方 WebUI 无法直接唤起 Clerk 登录的问题，在 `/admin` 原生封装完整生命周期：
- **总开关与免本机登录接入控制**：
  - **免本机登录邮箱接入 (`t3 connect --for <email>`)**：在控制台输入已验证 T3 账号邮箱即可生成核对验证码，容器侧不存储任何账号登录凭据；在已登录手机或桌面端核对批准后，运行中的 `t3` 后台 `HostEnrollment` 轮询自动完成隧道上线，支持随时查询状态或一键取消请求。
  - **无头设备码首次开启**（`t3 connect link --headless`）：实时解析流式输出并展示 **授权跳转链接 + 8 位确认码（一键复制）**；授权通过后自动平滑生效。
  - **日常关闭开关**：调用 `t3 connect unlink --base-dir /data/t3`（断开云中继隧道，同时自动清理未决接入请求，保留本地已授权凭据）。
  - **日常重新开启**：检测到本地已有有效授权时，直接调用 `t3 connect link --base-dir /data/t3` 快速恢复隧道，无需再次扫码验证。
  - **活跃任务保护**：若状态切换需重启 `t3 serve` 且检测到活跃任务，提供「待空闲时自动生效」与「立即重启生效」双选项。
- **免重启实时子开关 & 设备审批**：
  - 对接回环 `/api/connect/link-state` 与 `/api/connect/preferences`，实时热切换「手机端实时活动推送 (`publishAgentActivity`)」与「离线暂存 Webhook (`holdWebhooksWhileOffline`)」；
  - 对接 `t3 auth connect-device list / approve / revoke`，在控制台直接审批或吊销新接入手机/设备；
  - 内置 **外部编码 Agent 远程 MCP (`t3 mcp url`)** 接入面板：自动汇总 T3 Connect 云隧道 `https://<tunnel>/mcp` 与当前网关直连 `<origin>/mcp` 地址，一键复制 `claude mcp add --transport http t3 <url>` 与 `codex mcp add t3 --url <url>` 命令，并联动 `allowExternalMcp` 直连门禁快捷开启；
  - 提供独立危险操作「彻底退出并清除账号授权（`t3 connect logout`）」。

### 4.6 `ProviderToolchainService`（Agent 生态与 `mise` 工具链）
- **全生态 Agent CLI 与内置驱动管理**：内置 `Claude Code`、`Codex`、`OpenCode`、`Antigravity`、`Cursor`、**`GitHub Copilot`**（`copilot` / `@github/copilot`，对齐上游 T3 Code `v0.1.18+` 原生内置 `CopilotDriver`，在控制台「Agents 与工具链」页签作为一等公民支持一键安装/升级/卸载与版本探测）、**`ACP Registry`**（Kimi / Devin 等）、`Pi`、`Kiro`、`Muse Code`、`fx` 清单。自动识别 T3 内置的 `Cursor` SDK、`ACP Registry`（统计 `$T3CODE_HOME/caches/acp-registry/package-installs` 与 `$T3CODE_HOME/tools/<agentId>` 下已安装的 `npx`/`uvx`/二进制受管 Agent）以及 `$T3CODE_HOME/tools/codex` / `$T3CODE_HOME/tools/antigravity-acp` 原生托管运行时（含符号链接越界防护），同时支持 npm 包安装于持久化卷 `/data/providers`（`T3_PREINSTALL=core|none|all`）及控制台一键安装、升级、卸载与版本探测。
- **工作平面出站代理隔离注入**：统一管理出站代理（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`），仅向 `coder` 工作平面注入并与网关凭据严格物理隔离。
- **`mise` 多语言工具链面板**：基于底座内置的 `mise` 与 `uv`，在控制台提供 `Go`、`Rust`、`Bun`、`Deno`、`glab` (GitLab)、`fj` (Forgejo)、`gt` (Gitea)、`1password-cli` (`op`) 的状态查看与按需一键持久化安装。

### 4.7 `SnapshotService`（SQLite 安全快照与防呆还原）
- **双粒度快照**：
  - `config`（轻量配置级）：备份网关设置、`userdata` JSON 配置、自定义主题、Provider 配置与用户编写的 **自定义 Workflows (`$T3CODE_HOME/workflows`)**（自动排除 `.venv`、`node_modules` 等虚拟环境与依赖缓存）；
  - `full`（全量状态级）：额外包含 T3 SQLite 核心数据库（采用 SQLite 在线备份机制生成一致性副本，备份过程无需停服！自动排除可重新下载的 `runtime/versions` 二进制目录、`userdata/bin`、本地 Whisper/VAD/`audio.cpp`/`speech/cleanup` ONNX 模型、worktree 及受管 Provider 二进制缓存以保持快照小巧）。
- **防呆还原与跨端偏好同步**：
  - 归档导入前严格执行安全扫描：校验 `manifest.json` 版本与 SHA256、拒绝任何含 `..` 或绝对路径或越界软链的条目（防 Zip-Slip）、限制最大条目数与解压总大小；
  - 执行还原时强制获取 `T3ProcessSupervisor` 的 `maintenance` 独占锁，平滑停止 `t3 serve` 与桌面客户端，基于 `node:sqlite` 独占锁与 WAL 折叠清理残留 `-wal`/`-shm` 后原子替换（必要时保留 `.retained` 现场备份），最后重新拉起服务并过健康探针；
  - 支持 Desktop 与 Web 环境 UI 偏好一键同步（涵盖语音清理授权 `t3code:voice-cleanup-grant:v1`、原始录音开关 `t3code:voice-raw-audio:v1` 与项目最近调用脚本 `t3code:last-invoked-script-by-project` 等键值）。

### 4.8 `DiskCleanupService`（存储空间洞察、3 组 / 8 类安全清理与定时巡检）
- **卷空间与目录分布扫描（`GET /_t3gw/api/v1/storage/scan`）**：
  - 采集 `/data`（`data`）、`/home/coder`（`home`）、`/workspace`（`workspace`）与根文件系统（`root`）容量并按底层设备 ID 通过 `sameDeviceAs` 自动去重，同时统计核心数据目录占用分布；
  - 逐类计算可释放字节数（`reclaimableBytes`）、目标数（`itemCount`）、保护跳过数（`skippedCount`）、样例条目（`samples`）、保护说明（`protectedNote`）与实时拦截原因（`blockedReason`）。
- **三大清理分组（`caches` / `snapshots` / `logs_and_temp`）与八大分类**：
  - **安全包/工具与临时缓存（默认勾选、`safe`）**：
    1. `pkg_caches` — npm / pnpm / uv / pip / mise 等包管理器与下载缓存；
    2. `updater_and_temp` — 更新器暂存目录与残留临时包；
    3. `codex_tmp_backups` — Codex 运行产生的临时备份文件；
    4. `old_managed_tools` — 未被当前激活环境引用的旧版受管工具目录；
  - **历史快照保留裁剪（默认不勾选、`caution`）**：
    5. `old_snapshots` — 位于 `/data/snapshots` 中超出 `snapshotKeepCount`（默认保留最新 `2` 份；自动清理允许 `1..50`，手动清理允许 `0..50`）的历史归档；
  - **历史 Antigravity Scratch 与轮转日志（默认勾选、`safe`）**：
    6. `antigravity_scratch` — 超过 `scratchMinAgeDays`（默认 `1` 天，范围 `1..365`）未修改的 Antigravity `brain/*/scratch` 历史临时目录；
    7. `rotated_logs` — 已轮转的 T3 服务端追踪日志（`server.trace.ndjson.2+`，始终保留当前活动日志与 `.1`），以及超过 `logMinAgeDays`（默认 `7` 天，范围 `1..365`）未修改的 Provider 与 ACP 历史日志；
  - **可选 V8 / 浏览器缓存（默认不勾选、`caution`）**：
    8. `v8_browser_caches` — V8 字节码与无头/桌面浏览器缓存（清理后首次启动会按需重建，永不纳入定时自动清理）。
- **多层安全防呆与实时 SSE 日志流（`POST /_t3gw/api/v1/storage/cleanup`）**：
  - **活跃进程保护（Active-Process Guard）**：扫描与清理前检测是否存在运行中的版本更新、快照任务、浏览器或受管工具进程占用相应路径，冲突时以 `blockedReason` 拦截或跳过正在使用的目录；
  - **符号链接与路径越界防护（Symlink Containment）**：所有待删目标必须通过真实路径边界校验，绝不跟随跨目录符号链接，物理隔离 `/data/gateway` 凭据目录与 `/workspace` 用户代码区；
  - **降权安全删除（Privilege-Drop Safety）**：控制平面（`root`）清理工作平面目录（`/home/coder`、`/data/t3`）时统一以 `coder`（`PUID:PGID`）降权执行，旧快照清理经由 `SnapshotService` 仅作用于 `/data/snapshots`（`/data/providers` 仅参与目录占用统计而不执行删除），杜绝以特权身份误删非受管文件；
  - **SSE 异步流式日志**：支持以 `async: true` 接入后台任务域 `"storage"`，通过 `TaskDrawer` 实时流式推送逐类扫描与清理进度及释放字节数汇总；
  - **可配置定时自动清理**：由 `DiskAutoCleanupConfigSchema` 与 `DISK_AUTO_CLEANUP_ENABLED`（默认 `false`）、`DISK_AUTO_CLEANUP_INTERVAL_HOURS`（默认 `24`，`6..720`）、`DISK_SNAPSHOT_KEEP_COUNT`（默认 `2`，`1..50`）、`DISK_SCRATCH_MIN_AGE_DAYS`（默认 `1`，`1..365`）、`DISK_LOG_MIN_AGE_DAYS`（默认 `7`，`1..365`）、`DISK_AUTO_CLEANUP_SNAPSHOTS`（默认 `false`）驱动；定时巡检默认仅执行 `DISK_CLEANUP_AUTO_SAFE_CATEGORIES`（6 个安全类别），仅当显式启用 `DISK_AUTO_CLEANUP_SNAPSHOTS` 时追加裁剪超出保留上限的旧快照。

---

## 5. 前端视觉规范与多语言国际化 (i18n)

### 5.1 1:1 复刻 T3 Code 官方 WebUI 设计系统
控制台（`packages/console`）采用 **React 19 + Vite + Tailwind CSS v4 + Radix UI + Lucide Icons**，直接对齐 T3 Code 官方 `apps/web` 的视觉细节：
- **色彩与材质**：完整映射 `--background`、`--sidebar`、`--card`、`--popover`、`--border`、`--primary`、`--muted-foreground`、`--warning`、`--error`、`--success` 语义色阶，支持 **深色 (Dark) / 浅色 (Light) / 跟随系统 (System)**，浮层与顶栏复用同款 `surface-glass` 毛玻璃滤镜（`backdrop-filter: blur(12px~16px) saturate(1.08~1.14)`）。
- **紧凑几何尺度**：顶栏固定 `52px`、侧边栏内边距 `0.5rem`、标准控件圆角 `8px` (`0.5rem`)、卡片圆角 `12px` 配 `1px` 微边框与微妙顶边内高光，版本号/PID/哈希/日志统一采用等宽字体栈（`SF Mono / Consolas`）。
- **统一交互骨架**：
  - **初始化向导页 (`/setup`) & 登录页 (`/login`)**：纯净画布居中单卡片（复刻 T3 Composer 悬浮质感），支持键盘 `Enter` 极速提交与错误限流倒计时反馈。
  - **管理控制台 (`/admin`)**：复刻 T3 Settings 的「左侧紧凑分组侧边栏 + 右侧限宽内容滚动区（响应式适配桌面与手机抽屉）」布局，左上角常驻 **`← 返回 T3 Code`** 按钮，顶栏常驻核心运行状态脉冲灯、当前版本芯片、主题切换与语言切换器。

### 5.2 多语言国际化与全彩 Emoji 字体规范（默认简体中文 `zh-CN`）
1. **默认语言策略**：未手动修改语言偏好时，所有网关界面（初始化页、登录页、桌面唤醒页、`/admin` 控制台、接口业务提示）**默认强制使用 `简体中文 (zh-CN)`**，同时内置完整 **`English (en-US)`**（架构支持无损扩展日/韩/西/法/德等语言）。
2. **编译期强类型防漏翻**：
   - 以 `packages/console/src/i18n/locales/zh-CN.ts` 导出对象推导基准类型 `export type TranslationDict = typeof zhCN`；
   - `en-US.ts` 声明 `satisfies TranslationDict`，任何新增功能若漏写任一语言的文案，`tsc --noEmit` 直接编译失败阻断提交。
3. **跨层语言同步**：切换语言实时无刷新生效并持久化至网关配置；通过 `BrowserLocaleResolver` 自动联动 VNC 桌面及容器浏览器的 `LANGUAGE` / `LANG` / `--lang` / `--accept-lang`。
4. **全彩 Emoji 与中日韩字体零阉割支持（双镜像共享基线）**：
   - **历史痛点规避**：精简镜像若剥离 `fonts-noto-color-emoji` 会导致 T3 内置的 `html_render` 卡片渲染与无头网页截图出现 `□` 豆腐块；而 Fontconfig 若将单色符号字体排在彩色 Emoji 之前，会导致 Emoji 退化为黑白线框符号。
   - **双变体统一内置**：在共享 `base-dev` 底座层（即 `:latest` 与 `:headless` **100% 全部包含**）统一预装 `fonts-wqy-zenhei`、`fonts-wqy-microhei`、**`fonts-noto-color-emoji`** 与 `fonts-symbola`；
   - **标准 `/etc/fonts/local.conf` 优先级锁死**：在 `sans-serif`、`serif`、`monospace` 字体族中强制按 **`中日韩主字体 -> Noto Color Emoji -> Symbola`** 顺序回退，并显式绑定 `emoji` 族至 `Noto Color Emoji`，确保终端、无头截图、`html_render` 图表与 VNC 桌面均完整渲染高清彩色 Emoji。

---

## 6. Docker 多阶段镜像与持久化卷规范

### 6.1 满血零阉割多阶段构建矩阵（原生支持 `linux/amd64` + `linux/arm64`）

```mermaid
flowchart LR
    Builder["Stage 1: gateway-builder\n编译 TS 网关与 React 控制台"] --> BaseDev
    BaseDev["Stage 2: base-dev (100% 满血共享研发底座)\nDebian 13 Trixie + tini + gosu + 13 套 UTF-8 Locales\nbuild-essential + git + git-lfs + gh + ssh\nNode 22 LTS (corepack) + Python3 + uv + mise\nrg + fd + jq + curl + rsync + 7z + pigz + sqlite3 + ffmpeg + libvulkan1\n无头预览基础库 + 文泉驿正黑/微米黑 + Noto Color Emoji 全彩表情"]
    BaseDev --> Headless["Stage 3A: runtime-headless (:headless / :slim)\n内置官方纯服务端 t3-*-linux-*.tar.gz\nT3GW_VARIANT=headless"]
    BaseDev --> Full["Stage 3B: runtime-full (:latest 默认完整版)\n叠加 Xvfb + openbox + x11vnc + noVNC + websockify\n有头 Chromium + chromium-l10n 多语言包 + T3-Code-*.deb\nT3GW_VARIANT=full (桌面默认休眠 0 内存)"]
```

- **GitHub Actions 自动编译与 GHCR 发布地址**（[查看 GitHub Container Registry 镜像主页](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)）：
  - `ghcr.io/misaka-link/t3code-docker:latest`（及版本标签 `:<ver>` / `:v<ver>`，如 `:0.2.12` / `:v0.2.12`）→ 指向 `full`（`linux/amd64` + `linux/arm64` 原生双架构 Manifest）；
  - `ghcr.io/misaka-link/t3code-docker:headless` / `ghcr.io/misaka-link/t3code-docker:slim`（及 `:<ver>-headless` / `:v<ver>-headless`，如 `:0.2.12-headless` / `:v0.2.12-headless`）→ 指向 `headless`（`linux/amd64` + `linux/arm64` 原生双架构 Manifest）；
  - **默认预置上游版本与动态种子缓存击穿（Dynamic `T3_VERSION` Cache-Busting）**：GHCR 镜像默认预置上游稳定版 T3 Code **`v0.1.18`**（兼容至 **`v0.1.19-nightly`**，含 `#60715` 基于 `waitsForMigrations: true` 的安全回滚预检）；CI 在构建前动态查询 `pingdotgg/t3code` 最新稳定版标签并作为 `T3_VERSION` 构建参数仅注入 `headless` 与 `full` 末级阶段，既保证上游发版时自动刷新内置 T3 Code 种子层，又使共享 `base-dev` 满血底座层缓存 100% 无损复用。

### 6.2 标准持久化数据卷规划

| 容器内路径 | 推荐宿主机挂载 | 属主与权限 | 存储内容说明 |
| :--- | :--- | :--- | :--- |
| `/data/gateway` | `./data/gateway` | `root:root (0700)` | 网关口令哈希、Session 签名密钥、`gateway.config.json`（与 Agent 内核隔离） |
| `/data/t3` | `./data/t3` | `coder:coder (0755)` | `T3CODE_HOME`：含 `userdata/`（SQLite 数据库、T3 Connect 授权、配对状态）、`runtime/versions/` 多版本缓存与 `.staging/` |
| `/data/providers` | `./data/providers` | `coder:coder (0755)` | 在线安装的各家 Agent CLI（Claude / Codex / OpenCode 等）与 `mise` 持久化工具链 |
| `/home/coder` | `./data/home` | `coder:coder (0750)` | 各 Agent 登录态配置（`~/.claude`、`~/.codex`、`~/.config`、SSH/Git 配置），重建容器不掉登录 |
| `/data/snapshots` | `./data/snapshots` | `root:root (0700)` | 自动升级前备份与手动快照归档包 |
| `/workspace` | `./workspace` | `coder:coder (0755)` | 默认 AI 研发项目代码工作区 |

### 6.3 全参数单文件 `docker-compose.yml` 参考模板（免 `.env`，默认双 UID 隔离）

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
      PROXY_PORT: "3080"
      AUTH_TOKEN: ""               # 留空首次打开进入设密向导
      SESSION_SECRET: ""           # 留空自动生成随机签名密钥
      ADMIN_PATH: "/admin"         # 管理后台路径（支持热改）
      VNC_PATH: "/vnc"             # 虚拟桌面路径（支持热改）
      ENVIRONMENT_LABEL: "T3 Code Docker"
      DEFAULT_LOCALE: "zh-CN"      # zh-CN | en-US
      RELEASE_CHANNEL: "stable"    # stable | nightly
      LINKED_UPDATE_SNAPSHOT_MODE: ""
      MAX_RETAINED_VERSIONS: ""    # 留空默认 3，0 不限制
      SESSION_AUTO_PRUNE_DAYS: ""  # 留空默认 0 关闭，支持 1~365 天
      DISK_AUTO_CLEANUP_ENABLED: ""        # 留空默认 false 关闭
      DISK_AUTO_CLEANUP_INTERVAL_HOURS: "" # 留空默认 24，支持 6~720
      DISK_SNAPSHOT_KEEP_COUNT: ""         # 留空默认 2，支持 1~50
      DISK_SCRATCH_MIN_AGE_DAYS: ""        # 留空默认 1，支持 1~365
      DISK_LOG_MIN_AGE_DAYS: ""            # 留空默认 7，支持 1~365
      DISK_AUTO_CLEANUP_SNAPSHOTS: ""      # 留空默认 false 关闭
      PUID: "1000"
      PGID: "1000"
      TZ: "Asia/Shanghai"
      T3_PREINSTALL: "core"        # core | all | none
      DESKTOP_WIDTH: "1920"
      DESKTOP_HEIGHT: "1080"
      DESKTOP_IDLE_MINUTES: "30"
      TRUST_PROXY: "0"
      PUBLIC_URL: ""
      CLIENT_IP_HEADER: ""
      TRUSTED_PROXIES: ""
      ALLOW_PUBLIC_WEBHOOKS: ""
      ALLOW_GUEST_SHARING: ""
      ALLOW_EXTERNAL_MCP: ""
      ALLOW_NATIVE_CLIENT_PASSTHROUGH: ""
      IP_ACCESS_ENABLED: ""
      IP_WHITELIST_SCOPE: ""
      IP_ALLOWLIST: ""
      IP_DENYLIST: ""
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
      - ./data/gateway:/data/gateway
      - ./data/t3:/data/t3
      - ./data/providers:/data/providers
      - ./data/home:/home/coder
      - ./data/snapshots:/data/snapshots
      - ./workspace:/workspace
```

### 6.4 Root 权限启动容器编排模板（可选）

若宿主机开发场景需要容器内直接以 Root 身份运行（如 `apt` 装包、绑定低端口或宿主机挂载卷统一按 `root` 属主读写），可将 `PUID` / `PGID` 设为 `0`（由 `entrypoint.sh` 通过 `usermod -o` / `groupmod -o` 将 `coder` 映射至 UID/GID `0`），同时移除 `security_opt`、`cap_drop`、`cap_add` 限制以恢复完整容器默认 Root 能力；仅在涉及宿主机内核特权操作时再按需开启 `privileged: true`：

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # 无桌面版改为 :headless
    container_name: t3code
    hostname: t3code
    user: "0:0"
    # 仅需宿主机级内核特权（mount / iptables / DinD 等）时取消下方注释：
    # privileged: true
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
      CLIENT_IP_HEADER: ""
      TRUSTED_PROXIES: ""
      ALLOW_PUBLIC_WEBHOOKS: ""
      ALLOW_GUEST_SHARING: ""
      ALLOW_EXTERNAL_MCP: ""
      ALLOW_NATIVE_CLIENT_PASSTHROUGH: ""
      IP_ACCESS_ENABLED: ""
      IP_WHITELIST_SCOPE: ""
      IP_ALLOWLIST: ""
      IP_DENYLIST: ""
    volumes:
      - ./data/gateway:/data/gateway
      - ./data/t3:/data/t3
      - ./data/providers:/data/providers
      - ./data/home:/home/coder
      - ./data/snapshots:/data/snapshots
      - ./workspace:/workspace
```

> [!WARNING]
> **Root 权限模式安全边界变化**：启用 `PUID=0` / `PGID=0` 后，工作平面进程与 AI Agent 将与网关共享 UID `0`，`/data/gateway` 与 `/data/snapshots` 的 `0700` 内核隔离不再对工作平面生效；同时 `./workspace` 与 `./data/*` 新建文件属主将变为 `root:root`，且部分 Agent CLI（如 Claude Code）在 UID `0` 下会拒绝启用 `--dangerously-skip-permissions`。

---

## 7. Monorepo 目录蓝图与模块边界

```text
t3code-docker/
├── package.json                       # Monorepo 根配置 & 唯一工程版本号真源
├── pnpm-workspace.yaml                # Workspace 包声明
├── tsconfig.base.json                 # 全局严格 TypeScript 编译基线
├── vitest.workspace.ts                # 统一单元与集成测试入口
├── docs/
│   └── ARCHITECTURE.md                # 本系统架构与规划设计书
├── packages/
│   ├── shared/                        # @t3-docker/shared：前后端共享契约层
│   │   └── src/
│   │       ├── env.schema.ts          # 环境变量 Zod 解析与默认值
│   │       ├── config.schema.ts       # 动态持久化配置、IP 规则与路径防冲突校验
│   │       ├── ip-utils.ts            # IPv4/IPv6/CIDR 解析、规范化与网段匹配
│   │       ├── api.contracts.ts       # 所有模块请求/响应 DTO Zod Schemas
│   │       └── constants.ts           # 保留路由、错误码、Agent 与工具清单常量
│   ├── gateway/                       # @t3-docker/gateway：Fastify 安全网关与编排核心
│   │   ├── src/
│   │   │   ├── index.ts               # 进程入口、优雅停机信号处理
│   │   │   ├── app.ts                 # Fastify 实例装配、动态路由分发与 HTTP/WS 反代
│   │   │   ├── config/                # ConfigStore（原子写 + 内存热重载）
│   │   │   ├── security/              # 口令 scrypt 哈希、签名 Session、真实 IP 解析、IP 黑白名单、限流与 EnvSanitizer
│   │   │   ├── auth-bridge/           # T3AuthBridge（幂等配对、防重签 Singleflight、会话管理）
│   │   │   ├── supervisor/            # T3ProcessSupervisor（状态机、探针、RingBuffer SSE 日志）
│   │   │   ├── versions/              # VersionHubService（Release 探测、SHA256、原子切换与自动回滚）
│   │   │   ├── desktop/               # DesktopSupervisor（按需 Xvfb/VNC、空闲休眠、桌面端挂载）
│   │   │   ├── connect/               # T3ConnectService（设备码流解析、unlink/link 开关、设备审批）
│   │   │   ├── providers/             # ProviderToolchainService（Agent CLI、浏览器 MCP、mise 工具链）
│   │   │   ├── snapshots/             # SnapshotService（SQLite 安全备份、归档安全校验与停服还原）
│   │   │   ├── storage/               # DiskCleanupService（卷空间巡检、3 组/8 类安全清理、降权防逃逸与定时清理）
│   │   │   └── routes/                # 按领域拆分的 `/_t3gw/api/*` 路由控制器
│   │   └── test/                      # 网关各模块单元与集成测试
│   └── console/                       # @t3-docker/console：T3 风格 Web 控制台与门禁页
│       └── src/
│           ├── i18n/                  # 编译期强类型多语言字典（默认 zh-CN + en-US）
│           ├── styles/                # T3 Code 官方同源 Tailwind v4 主题变量
│           ├── components/ui/         # 原子组件（Button, Card, Switch, Dialog, Badge, LogViewer...）
│           ├── components/layout/     # T3 Settings 风格侧边栏壳层与顶栏
│           └── pages/
│               ├── SetupPage.tsx      # 首次启动初始化设密与语言向导
│               ├── LoginPage.tsx      # 极简口令登录页
│               ├── VncWakePage.tsx    # 桌面按需唤醒过渡页
│               ├── OverviewPage.tsx   # 核心运行状态、快捷控制、SSE 日志与 Doctor 维护
│               ├── VersionsPage.tsx   # Stable/Nightly 更新、缓存版本秒切与回滚
│               ├── ProvidersPage.tsx  # Agent CLI 一键管理、浏览器 MCP、mise 工具链
│               ├── ConnectPage.tsx    # T3 Connect 开关/设备码绑定/设备审批、扫码配对与网关安全路径
│               ├── DesktopPage.tsx    # VNC 桌面启停、分辨率、自动休眠与浏览器控制
│               ├── SnapshotsPage.tsx  # 快照创建、导出导入、配置/全量安全还原
│               └── StorageTab.tsx     # 「存储与清理」卷空间/目录分析、3 组/8 类勾选清理与定时自动清理策略
├── docker/
│   ├── Dockerfile                     # 多阶段构建（gateway-builder -> base-dev -> headless / full）
│   ├── entrypoint.sh                  # 极简权限初始化、销毁敏感 env、降权启动网关
│   └── scripts/
│       └── verify-deb-sha512.mjs      # 官方 .deb SHA-512 构建校验脚本
├── docker-compose.yml                 # 默认完整版编排（含按需 VNC 桌面）
├── docker-compose.headless.yml        # 无桌面满血研发版编排
└── .env.example                       # 详尽中文注释的环境变量模板
```

---

## 8. 网关内部 API 契约总览

所有网关自有 API 均收敛在 `/_t3gw/api/v1/*` 下（公开接口仅限初始化状态查询与登录提交，其余全部强制校验网关管理员 Session 与 CSRF 同源策略）：

- **公开门禁接口**
  - `GET  /_t3gw/api/v1/bootstrap` — 返回初始化状态（是否需要 Setup、当前登录态、默认语言、自定义路径、镜像 `desktopSupported` 能力、套件版本号）
  - `POST /_t3gw/api/v1/auth/setup` — 首次初始化设置管理员口令与偏好语言
  - `POST /_t3gw/api/v1/auth/login` — 口令登录（含 IP 速率限制）
  - `POST /_t3gw/api/v1/auth/logout` — 退出当前网关会话
- **核心进程与维护 (`/supervisor`)**
  - `GET  /_t3gw/api/v1/supervisor/status` — `t3 serve` 状态机、PID、运行时长、磁盘/内存指标
  - `POST /_t3gw/api/v1/supervisor/action` — 执行 `start | stop | restart | doctor`
  - `GET  /_t3gw/api/v1/supervisor/logs` — SSE 实时日志流与历史环形缓冲
- **版本中心 (`/versions`)**
  - `GET  /_t3gw/api/v1/versions` — 当前版本、本地已安装版本列表、保留上限 (`maxRetainedVersions`)、远端 `stable`/`nightly` 最新 Release 信息
  - `POST /_t3gw/api/v1/versions/install` — 下载校验并原子切换至指定版本（升级前可选快照 + 失败自动回滚 + 自动按保留上限清理旧版）
  - `POST /_t3gw/api/v1/versions/prune` — 一键清理除当前激活版本外的全部历史缓存槽位，返回已删除版本列表与释放空间
  - `DELETE /_t3gw/api/v1/versions/:version` — 清理指定非当前激活的历史版本目录释放磁盘
- **T3 Connect 与访问配对 (`/access` & `/connect`)**
  - `GET  /_t3gw/api/v1/connect/status` — 读取 `t3 connect` 状态、实时偏好与待审批设备列表
  - `POST /_t3gw/api/v1/connect/toggle` — 开启/关闭 T3 Connect（未授权时返回流式设备码任务 ID）
  - `POST /_t3gw/api/v1/connect/preferences` — 热更新 `publishAgentActivity` / `holdWebhooksWhileOffline`
  - `POST /_t3gw/api/v1/connect/devices/:code` — 批准 (`approve`) 或吊销 (`revoke`) T3 Connect 设备
  - `POST /_t3gw/api/v1/connect/logout` — 彻底清除 T3 Connect 账号授权
  - `GET  /_t3gw/api/v1/access/sessions` — 列出活跃 T3 会话（含在线态、`lastConnectedAt`、签发时间与设备/IP 元数据）与未消费配对码
  - `POST /_t3gw/api/v1/access/pairings` — 幂等获取或重新签发扫码配对链接
  - `DELETE /_t3gw/api/v1/access/sessions/:id` — 吊销指定 T3 会话
  - `POST /_t3gw/api/v1/access/sessions/revoke-batch` — 批量吊销选中的多个 T3 客户端会话并返回最新会话列表
  - `POST /_t3gw/api/v1/access/sessions/prune-idle` — 一键清理连续闲置达到指定天数（`idleDays`）的离线会话（默认保留在线会话与 T3 Connect 设备）
  - `PUT  /_t3gw/api/v1/settings` — 热更新网关口令、`adminPath`、`vncPath`、`trustProxy`、`clientIpHeader`、`trustedProxies`、`allowPublicWebhooks`、`allowGuestSharing`、`allowExternalMcp`、`allowNativeClientPassthrough`、`ipAccessControl`（含服务端 `SELF_LOCKOUT_PREVENTED` 自锁校验与实时检测 IP 诊断）、`linkedUpdateSnapshotMode`、`maxRetainedVersions`（调低时即时触发旧版本裁剪）、`sessionAutoPruneDays`（开启或下调时即时触发闲置会话清理并按 6 小时周期后台巡检）、`diskCleanup`（定时磁盘自动清理开关、巡检周期、快照保留数、Scratch/日志保护天数与旧快照自动裁剪策略）及默认语言
- **虚拟桌面管控 (`/desktop`)**
  - `GET  /_t3gw/api/v1/desktop/status` — 休眠/运行状态、分辨率、活跃连接数、剩余自动休眠倒计时
  - `POST /_t3gw/api/v1/desktop/action` — `start | stop | restart | launch-t3-desktop | launch-chromium`
  - `PUT  /_t3gw/api/v1/desktop/config` — 更新分辨率与空闲自动休眠分钟数
- **Providers 与工具链 (`/providers`)**
  - `GET  /_t3gw/api/v1/providers` — Agent CLI 与 `mise` 工具链安装状态及版本、浏览器 MCP 与当前代理配置
  - `POST /_t3gw/api/v1/providers/packages` — 安装/升级/卸载指定 Agent CLI 或 `mise` 工具
  - `PUT  /_t3gw/api/v1/providers/env` — 更新 `coder` 工作平面出站代理配置
- **快照与还原 (`/snapshots`)**
  - `GET  /_t3gw/api/v1/snapshots` — 本地快照列表、类型 (`config`/`full`)、体积、对应 T3 版本
  - `POST /_t3gw/api/v1/snapshots` — 创建新快照
  - `POST /_t3gw/api/v1/snapshots/:id/restore` — 执行安全停服还原（支持选择 `config-only` 或 `full`）
  - `POST /_t3gw/api/v1/snapshots/import` & `GET /_t3gw/api/v1/snapshots/:id/export` — 归档上传校验导入与下载导出
- **存储与磁盘清理 (`/storage`)**
  - `GET  /_t3gw/api/v1/storage/scan` — 扫描卷空间占用（`data`/`home`/`workspace`/`root`）、目录体积分布与 3 组 / 8 类可清理目标及活跃进程拦截状态（支持查询参数 `snapshotKeepCount`、`scratchMinAgeDays`、`logMinAgeDays`）
  - `POST /_t3gw/api/v1/storage/cleanup` — 按选定分类执行同步或异步（`async: true`，推送 SSE 实时任务日志流至 `TaskDrawer`）安全磁盘清理，返回总释放字节数、删除/跳过/失败计数与各分类明细

---

## 9. 分阶段实施路线图与质量门禁

为确保每一步扎实可测、绝不堆砌半成品代码，工程分 **5 个里程碑阶段（Phases）** 推进：

### Phase 1：Monorepo 工程骨架、安全门禁与核心反向代理底座
- 初始化 `pnpm workspace`、`tsconfig.base.json`、Vitest 与 `@t3-docker/shared` Zod 契约包；
- 实现网关配置原子持久化（`ConfigStore`）、`scrypt` 口令认证、IP 限流、动态 `adminPath`/`vncPath` 路由引擎；
- 实现 `EnvSanitizer`、`T3ProcessSupervisor` 状态机、HTTP/WebSocket 全双工反代与 `T3AuthBridge` 防重签自动配对；
- **门禁验收**：配置校验、防重签幂等锁、路径防冲突、子进程环境变量剥离单元测试 100% 通过。

### Phase 2：T3 官方风格多语言前端（Setup / Login / Console 核心框架）
- 搭建 `@t3-docker/console`（React 19 + Vite + Tailwind v4），落地 1:1 T3 官方 Light/Dark 语义 Token 与强类型中英双语包（默认 `zh-CN`）；
- 完成首次启动初始化页 (`SetupPage`)、登录页 (`LoginPage`)、控制台侧边栏布局与 `OverviewPage`（含实时状态控制、SSE 日志查看器、`t3 doctor` 触发）。
- **门禁验收**：`tsc --noEmit` 强类型及双语词条对齐零报错，前后端联调跑通完整首次初始化 → 登录 → 免配对码进 WebUI 闭环。

### Phase 3：版本中心（热升级/回滚）与 T3 Connect 控制台闭环
- 实现 `VersionHubService`（GitHub Releases 探测缓存、SHA256 校验、`.deb`/`tar.gz` 同卷 staging 原子解包、升级前快照与健康检查失败自动回滚）及前端 `VersionsPage`；
- 实现 `T3ConnectService`（设备码流解析、免重登开关切换、实时子偏好、接入设备审批）与手动扫码配对管理及前端 `ConnectPage`。
- **门禁验收**：模拟损坏包/启动超时自动回滚集成测试通过；配对码与会话防重复签发测试通过。

### Phase 4：按需虚拟桌面共生、Providers 工具链与安全快照
- 实现 `DesktopSupervisor`（Xvfb/openbox/x11vnc/websockify 进程组管理、空闲自动休眠、T3 桌面版客户端挂载防抢锁、语言同步）及 `DesktopPage` + `VncWakePage`；
- 实现 `ProviderToolchainService`（Agent CLI、双轨浏览器 MCP、`mise` 工具链）及 `ProvidersPage`；
- 实现 `SnapshotService`（SQLite 安全备份、防路径穿越归档校验、独占锁停服还原）及 `SnapshotsPage`。
- **门禁验收**：Zip-Slip 恶意归档拦截测试、快照还原事务锁测试、桌面空闲休眠状态机测试全部通过。

### Phase 5：满血底座双变体 Docker 镜像、Compose 编排与端到端真机验收
- 编写多阶段 `docker/Dockerfile`（共享满血 `base-dev` 含全彩 Emoji 与中日韩字体 -> `headless` / `full` 含 `chromium-l10n`）、双 UID 降权 `entrypoint.sh`；
- 编写 `docker-compose.yml`、`docker-compose.headless.yml`、`.env.example`、GitHub Actions 双架构 (`amd64` + `arm64`) 构建工作流与项目 `README.md`；
- **门禁验收**：实机构建 `full` 与 `headless` 镜像，验证双 UID 权限边界、`/workspace` 环境变量纯净度、**浏览器 UI 语言随后台中/英切换同步生效、两款镜像下中文与彩色 Emoji 渲染零豆腐块/零黑白降级**、WebUI + VNC 桌面版同时打开实时同步、在线版本升级回滚与重启持久化。
