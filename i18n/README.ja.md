<div align="center">

# T3 Code Docker

[简体中文](../README.md) · [English](README.en.md) · **日本語** · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

公式 [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) 向けの本番コンテナスイート<br>
T3 公式スタイル Web Admin ゲートウェイ · 無改変ホットアップデート · T3 Connect 管理 · オンデマンド VNC デスクトップを 1 コマンドで起動。

[![Suite](https://img.shields.io/badge/Suite-v0.2.12-111827?style=flat-square)](../package.json)
[![CI & Multi-Arch Build](https://img.shields.io/github/actions/workflow/status/misaka-link/t3code-docker/docker-build.yml?branch=main&style=flat-square&label=CI%20%26%20Build)](https://github.com/misaka-link/t3code-docker/actions/workflows/docker-build.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22_LTS-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Debian](https://img.shields.io/badge/Debian-13_Trixie-A81D33?style=flat-square&logo=debian&logoColor=white)](https://www.debian.org/)
[![Arch](https://img.shields.io/badge/Arch-amd64_%C2%B7_arm64-6B7280?style=flat-square)](#イメージ選択)
[![GHCR](https://img.shields.io/badge/GHCR-t3code--docker-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/misaka-link/t3code-docker/pkgs/container/t3code-docker)

**100% TypeScript (`strict: true`) + Fastify + React 19 + Tailwind CSS v4** 構築 ｜ 公式バイナリ無改変（Zero Monkey-Patching）

**[主な機能](#主な機能)** · **[イメージ選択](#イメージ選択)** · **[クイックスタート](#クイックスタート)** · **[環境変数](#環境変数)** · **[高度なデプロイ](#高度なデプロイ)** · **[ローカル開発](#ローカル開発)**

<sub>[公式 T3 Code リポジトリ](https://github.com/pingdotgg/t3code) · [公式 Releases](https://github.com/pingdotgg/t3code/releases) · [本プロジェクト Releases](https://github.com/misaka-link/t3code-docker/releases) · [アーキテクチャ設計書](../docs/ARCHITECTURE.md)</sub>

</div>

## 主な機能

| | |
|---|---|
| **公式同源 Web Admin** | 単一ポート（`:3080`）で WebUI（`/`）・管理画面（`/admin`）・VNC デスクトップ（`/vnc`）を提供。パス動的変更・日英中フォント・ダーク/ライトテーマ対応 |
| **認証ゲート & 重複セッション防止** | 初回セットアップウィザード（`scrypt` ハッシュ + IP レート制限）。`T3AuthBridge` が `t3_session_*` と Singleflight ロックで重複トークン発行を防止。コンソールで **アクティブセッションのアイドル時間・デバイス情報表示**、**複数選択一括失効**、**ワンクリックアイドル整理**、および **自動アイドル整理**（`SESSION_AUTO_PRUNE_DAYS`、既定オフ・6 時間ごとに実行しオンライン/T3 Connect/VNC Desktop を保護）に対応 |
| **ネイティブクライアント直結 & IP アクセス制御** | オプトインの **T3 ネイティブクライアント・連携環境パススルー**（`ALLOW_NATIVE_CLIENT_PASSTHROUGH`、既定 `false`）により、LAN / Tailscale / 信頼済み HTTPS リバースプロキシ経由で T3 Desktop（`Add route`）・T3 Mobile・`app.t3.codes`・Linked Environments（`Peer Links`）の HTTP API と WebSocket（`/ws`・`/ws/voice`・`/api/preview/tunnel`・`/api/preview-stream/ws`）をクロスオリジン Cookie 除去（CSWSH 対策）付きで直結しつつ、`adminPath`・`vncPath`・`/_t3gw/*` はゲートウェイ認証下に厳格保持。加えて **統一リアルクライアント IP 解決**（`TRUST_PROXY` / `CLIENT_IP_HEADER` / `TRUSTED_PROXIES`：右から左のホップ剥離・信頼済みピア偽装防止・コンソール上のリアルタイム IP 診断）と **ゲートウェイ IP 許可/拒否リスト**（`IP_ACCESS_ENABLED` / `IP_WHITELIST_SCOPE` / `IP_ALLOWLIST` / `IP_DENYLIST`：HTTP/WebSocket 両対応の IPv4/IPv6/CIDR、拒否優先評価、サーバー側セルフアウト防止 `SELF_LOCKOUT_PREVENTED`、ループバック保護、`IP_ACCESS_ENABLED=false` 緊急復旧オーバーライド）を搭載 |
| **無改変ホット & 連動アップデート** | 上流 **Service Launcher Protocol 4**（`selfUpdate: "boot-service"`、`waitsForMigrations: true` 大規模 DB・安全ロールバック事前チェック互換 `#59972`/`#60715`（`v0.1.19-nightly` まで対応）、30 分超 SQLite 更新向け `migrating` ハートビート対応）に完全対応。デスクトップ/モバイルからの **Update everything** 一括更新（`:latest` では上流 `stageLatest()` 連動のバックグラウンド無停止 `.deb` 事前展開 + VNC 自動同期、サーバー停止前に実施する無停止オンライン SQLite 事前バックアップ `#60023`/`#63498`/`#63687` と `node:sqlite` 排他ロック/WAL 統合、コミット時アトミック破棄 `#54316` / `.retained` 保護付きロールバック復元）、Version Hub のダウンロード・切替・連動自己更新のリアルタイム SSE タスクログ（`TaskDrawer`）、設定可能な **ローカル保持バージョン上限**（`MAX_RETAINED_VERSIONS`、既定 `3`、`0` で無制限）、**ワンクリック非アクティブ版クリーンアップ**、および `/admin` 高速切替をサポート |
| **T3 Connect 可視化管理** | 本機サインイン不要のメール登録リクエスト（`t3 connect --for <email>`）とデバイスコード認証、外部 Agent 用リモート OAuth 2.1 MCP（`t3 mcp url`）パネル＆透過スイッチ（承認画面 `/connect-agent` はゲートウェイ保護を維持）、認証保持オン/オフ切替、トンネル疎通/プロトコル（QUIC/HTTP2）診断、Live Activities 設定、接続デバイス承認 |
| **オンデマンド VNC デスクトップ** | `:latest` は待機時 **0 MB RAM** で休止。起動時は稼働中の `t3 serve` に接続する T3 Desktop と有頭 Chromium（`localhost` OAuth 用）を提供 |
| **3 モードブラウザ切替** | デフォルトの T3 内蔵 `preview_*` に加え、遅延起動型 `@t3-docker/desktop-browser-mcp` や独立ヘッドレス `@playwright/mcp` へ切替可能 |
| **フル開発基盤 & 権限モード** | 両イメージ共通で `build-essential`/`git`/`gh`/`Node 22`/`Python3+uv`/`mise`/`op`/カラー絵文字を搭載。コンソールの **Agents & Toolchains** タブで **GitHub Copilot CLI**（`copilot` / `@github/copilot`、上流 `v0.1.18+` 内蔵 `CopilotDriver` 準拠）のワンクリック導入・更新・検出に対応。GHCR イメージ既定内蔵の上流安定版 T3 Code は **`v0.1.18`**（**`v0.1.19-nightly`** まで対応、CI が最新安定版 `T3_VERSION` を動的解決し `base-dev` キャッシュを 100% 維持）。標準の非 root 隔離に加え [Root 権限起動](#root-権限でのコンテナオーケストレーション)にも対応 |
| **安全なスナップショット** | 並行安全なオンライン整合 SQLite & カスタム **Workflows (`$T3CODE_HOME/workflows`)** バックアップ（`userdata/bin`・音声/ONNX モデル・worktree・管理バイナリキャッシュを自動除外）、2 GiB 大容量添付プロキシ・ACP Registry 対応、Zip-Slip 検証、保守ロック復元、Desktop/Web UI 設定同期（`t3code:voice-cleanup-grant:v1`・`t3code:voice-raw-audio:v1`・`t3code:last-invoked-script-by-project` 等） |
| **ストレージ & ディスククリーンアップ** | `/admin` に **ストレージとクリーンアップ** タブを追加。ボリューム使用量とディレクトリ内訳をスキャンし、**3 グループ / 8 カテゴリ**（安全なパッケージ/ツールキャッシュ・古いスナップショット保持整理・履歴 Antigravity scratch & ローテートログ・任意の V8/ブラウザキャッシュ）をリアルタイム **SSE ログ (`TaskDrawer`)** 付きで安全削除。稼働中プロセス保護・シンボリックリンク越境防止・権限降格（Privilege-Drop）安全対策および `DISK_*` 定期自動クリーンアップに対応 |

---

## イメージ選択

| | **フルデスクトップ版** | **ヘッドレス版** |
|---|:---:|:---:|
| **タグ** | **`:latest`** | **`:headless`**（別名 `:slim`） |
| **ベース** | `node:22-trixie-slim` | `node:22-trixie-slim` |
| **開発ツールチェーン・絵文字・CJK フォント** | ✅ 100% フル搭載 | ✅ 100% フル搭載 |
| **T3 内蔵ヘッドレスブラウザ・管理画面・T3 Connect** | ✅ | ✅ |
| **オンデマンド VNC (`/vnc`) + Chromium + T3 Desktop** | ✅（待機時 0 MB） | — |
| **対応アーキテクチャ** | `amd64` + `arm64` | `amd64` + `arm64` |

```bash
docker pull ghcr.io/misaka-link/t3code-docker:latest
docker pull ghcr.io/misaka-link/t3code-docker:headless
```

---

## クイックスタート

> [!TIP]
> `AUTH_TOKEN` を空にすると初回アクセス時にパスワード設定ウィザードが開きます。

### `docker compose`（推奨・標準隔離モード）

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # ヘッドレス版は :headless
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
      TZ: "Asia/Tokyo"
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

### アクセス URL

| 項目 | URL | 説明 |
|---|---|---|
| T3 Code WebUI | `http://<ホストIP>:3080/` | 公式 T3 Code ワークスペース |
| 管理コンソール | `http://<ホストIP>:3080/admin` | 状態監視・更新・T3 Connect・Providers・スナップショット・ストレージ整理 |
| VNC デスクトップ | `http://<ホストIP>:3080/vnc` | `:latest` のみ |

---

## 環境変数

| 変数名 | デフォルト | 説明 |
|---|---|---|
| `PROXY_PORT` / `PROXY_HOST` | `3080` / `0.0.0.0` | 統一リスンポート・バインドアドレス |
| `AUTH_TOKEN` | *(空)* | 初期管理パスワード（空でウィザード起動） |
| `ADMIN_PATH` / `VNC_PATH` | `/admin` / `/vnc` | 管理画面・VNC パス（動的変更可；上流 `T3 Code Wrapped` の `/wrapped` を含む `RESERVED_ROUTE_PREFIXES` で保護） |
| `ENVIRONMENT_LABEL` | `T3 Code Docker` | T3 Code / T3 Connect 上の表示名 |
| `DEFAULT_LOCALE` | `zh-CN` | 初期 UI 言語（`zh-CN` / `en-US`） |
| `RELEASE_CHANNEL` | `stable` | 更新チャネル（`stable` / `nightly`） |
| `RELEASE_BASE_URL` | *(空)* | カスタム T3 リリースミラー URL（`T3CODE_RELEASE_BASE_URL` 互換） |
| `MAX_RETAINED_VERSIONS` | `3` | ローカルに保持する最大インストールバージョン数（既定 `3`、`0` で無制限；アクティブ版を常に保護し古い非アクティブ版を自動削除、管理画面から動的変更可） |
| `SESSION_AUTO_PRUNE_DAYS` | `0` *(無効)* | N 日以上アイドル状態のオフライン T3 クライアントセッションを自動失効（`1`〜`365`、`0` で無効；6 時間ごと＆有効化/短縮時に即時実行、オンライン・T3 Connect・VNC Desktop は保護、管理画面から動的変更可） |
| `DISK_AUTO_CLEANUP_ENABLED` | `false` *(無効)* | 安全な 6 カテゴリ（パッケージ/ツールキャッシュ・更新一時ファイル・Codex バックアップ・旧管理ツール・期限切れ Antigravity scratch・ローテートログ）の定期自動ディスククリーンアップを有効化（管理画面から動的変更可） |
| `DISK_AUTO_CLEANUP_INTERVAL_HOURS` | `24` | 自動ディスククリーンアップの実行間隔（時間、`6`〜`720`；管理画面から動的変更可） |
| `DISK_SNAPSHOT_KEEP_COUNT` | `2` | スナップショット整理時に保持する最新スナップショット数（自動整理 `1`〜`50`、手動 `0`〜`50`；管理画面から動的変更可） |
| `DISK_SCRATCH_MIN_AGE_DAYS` | `1` | 直近 N 日以内に更新された Antigravity `brain/*/scratch` を保護（`1`〜`365`；管理画面から動的変更可） |
| `DISK_LOG_MIN_AGE_DAYS` | `7` | 直近 N 日以内に更新された Provider / ACP ログを保護（`1`〜`365`；管理画面から動的変更可） |
| `DISK_AUTO_CLEANUP_SNAPSHOTS` | `false` *(無効)* | 定期自動クリーンアップ時に `DISK_SNAPSHOT_KEEP_COUNT` を超える古いスナップショットも自動整理（管理画面から動的変更可） |
| `PUID` / `PGID` | `1000` / `1000` | ワーカー UID/GID（`0` / `0` で Root 起動） |
| `TZ` | `Asia/Shanghai` | タイムゾーン |
| `T3_PREINSTALL` | `core` | 初回自動導入 Agent CLI（`core` / `all` / `none`） |
| `TRUST_PROXY` / `PUBLIC_URL` | `0` / *(空)* | リバースプロキシ配下での設定（`CLIENT_IP_HEADER` / `TRUSTED_PROXIES` と併用して実クライアント IP を解決） |
| `CLIENT_IP_HEADER` / `TRUSTED_PROXIES` | *(空・既定 `auto`)* / *(空)* | `TRUST_PROXY=true` 時の IP ヘッダー指定（`auto` / `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` / `true-client-ip`）および信頼プロキシ IP/CIDR（空欄はループバック + RFC1918/ULA プライベートブリッジ、右から左のホップ剥離＆コンソール診断対応） |
| `ALLOW_PUBLIC_WEBHOOKS` | *(空・既定で無効)* | 空欄時は管理画面で切替。`1` で `/api/hooks/:hookId/:token` を透過許可 |
| `ALLOW_GUEST_SHARING` | *(空・既定で無効)* | 空欄時は管理画面で切替。`1` で `/api/guest/*`・`/guest/*`・`/share/*` を透過許可 |
| `ALLOW_EXTERNAL_MCP` | *(空・既定で無効)* | 空欄時は管理画面で切替。`1` で外部 Agent 向け OAuth 2.1 MCP（`/mcp`・`/.well-known/oauth-*`・`/oauth/mcp/*`）を透過許可（`/connect-agent` 承認はゲートウェイ保護を維持） |
| `ALLOW_NATIVE_CLIENT_PASSTHROUGH` | *(空・既定で無効)* | 空欄時は管理画面で切替。LAN / Tailscale / 信頼 HTTPS 経由の T3 Desktop（`Add route`）・T3 Mobile・`app.t3.codes`・Linked Environments（`Peer Links`）直結を許可（クロスオリジン Cookie 除去による CSWSH 対策付き；`adminPath`・`vncPath`・`/_t3gw/*` はゲートウェイ認証を維持） |
| `IP_ACCESS_ENABLED` | *(空・既定で無効)* | 空欄時は管理画面で切替。HTTP/WebSocket 共通の IPv4/IPv6/CIDR アクセス制御を有効化（`SELF_LOCKOUT_PREVENTED`・ループバック保護付き；ロックアウト時は明示的に `false` 指定で緊急復旧可能） |
| `IP_WHITELIST_SCOPE` | *(空・既定 `all`)* | 許可リスト適用範囲：`all`（全ルート）または `passthrough`（未認証パススルールートのみ；拒否リストは常に全体適用） |
| `IP_ALLOWLIST` / `IP_DENYLIST` | *(空)* | カンマ区切りの許可 / 拒否 IPv4・IPv6・CIDR（例: `192.168.1.0/24,100.64.0.0/10`）。拒否リストは常に許可リストより優先評価 |
| `DISABLE_TELEMETRY` | `true` *(既定で無効化)* | 既定で `T3CODE_TELEMETRY_TIER=off` により T3 / Antigravity テレメトリを無効化。空欄時は画面制御、`0`（または管理画面で有効化）でネイティブ 3 段階テレメトリ（`Off` / `Minimal` / `Full`）を解放、`1` で強制無効 |

全項目テンプレートは [`.env.example`](../.env.example) を参照してください。

---

## 高度なデプロイ

### Root 権限でのコンテナオーケストレーション

コンテナ内で `apt install` や特権操作を行う場合は、以下のいずれかを使用します。

#### 方式 A：標準 Root モード（推奨）

`user: "0:0"` と `PUID: "0"` / `PGID: "0"` を指定し、`security_opt`・`cap_drop`・`cap_add` を削除します（[entrypoint.sh](../docker/entrypoint.sh) が `coder` を UID/GID `0` にマップします）：

```yaml
services:
  t3code:
    image: ghcr.io/misaka-link/t3code-docker:latest # ヘッドレス版は :headless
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
      TZ: "Asia/Tokyo"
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

#### 方式 B：特権 Root モード（`privileged: true`）

マウントや `iptables` 等のカーネル特権が必要な場合のみ、方式 A に `privileged: true`（または必要最小限の `cap_add`）を追加してください。

> [!WARNING]
> **Root 起動時の注意点**：
> 1. `/data/gateway` および `/data/snapshots` の `0700` 隔離が無効化され、AI Agent からも読み取り可能になります。
> 2. ホスト上の `./workspace` や `./data/*` の新規ファイル所有者が `root:root` になります。
> 3. Claude Code は UID `0`（root）環境で `--dangerously-skip-permissions` の使用を拒否します。

---

## ローカル開発

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

詳細は **[システムアーキテクチャ設計書 (`docs/ARCHITECTURE.md`)](../docs/ARCHITECTURE.md)** をご覧ください。

## 謝辞

- [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- [misaka-link/deepseek-harness-docker](https://github.com/misaka-link/deepseek-harness-docker)
