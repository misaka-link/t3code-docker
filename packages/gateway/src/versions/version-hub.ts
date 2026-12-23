import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import * as tar from "tar";
import {
  resolvePreSwitchSnapshotScope,
  type GatewayEnv,
  type PreSwitchSnapshotMode,
  type ReleaseChannel,
  type ReleaseItem,
  type VersionSwitchPhase,
  type VersionSwitchProgress,
  type VersionsOverview,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import type { DesktopSupervisor } from "../desktop/desktop-supervisor.js";
import { mergeNoProxy } from "../security/env-sanitizer.js";
import { extractRuntimeSecrets, sanitizeLogLine } from "../security/log-sanitizer.js";
import type { SnapshotService } from "../snapshots/snapshot-service.js";
import {
  chownPathToCoderIfRoot,
  compareExactServiceVersions,
  isExactServiceVersion,
  type PendingServiceUpdate,
  type TerminalServiceUpdateOutcome,
} from "../supervisor/service-protocol.js";
import type {
  RemoteSelfUpdateCoordinator,
  T3ProcessSupervisor,
} from "../supervisor/t3-supervisor.js";
import type { OperationTaskManager, TaskRunContext } from "../tasks/operation-task-manager.js";
import { fileExists, writeFileAtomic } from "../utils/atomic-fs.js";
import { getFreeDiskMb, runWorkerCommand, syncT3CliBinShim } from "../utils/cli-runner.js";

export interface GithubReleaseAsset {
  readonly name: string;
  readonly size: number;
  readonly browser_download_url: string;
}

export interface GithubReleasePayload {
  readonly tag_name: string;
  readonly prerelease: boolean;
  readonly draft: boolean;
  readonly published_at: string;
  readonly body?: string;
  readonly assets?: readonly GithubReleaseAsset[];
}

export interface FilteredReleaseInfo {
  readonly version: string;
  readonly tagName: string;
  readonly channel: ReleaseChannel;
  readonly publishedAt: string;
  readonly notesSummary: string;
  readonly assetName: string;
  readonly assetSizeMb: number | null;
}

const RELEASE_CACHE_TTL_MS = 10 * 60_000;
const RELEASE_TAG_REGEX = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
const MIN_FORWARD_PROGRESS_BYTES = 64 * 1024;
const MAX_CONSECUTIVE_STALLS = 6;
const MAX_RESUME_SEGMENTS = 64;
const PRESTAGE_MAX_ATTEMPTS = 2;
const PRESTAGE_RETRY_BACKOFF_MS = 10 * 60_000;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((r) => setTimeout(r, ms));
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function redactUrlForDiagnostics(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.search) {
      parsed.search = "";
      return `${parsed.toString()}?[redacted]`;
    }
    return parsed.toString();
  } catch {
    return rawUrl.split("?")[0] ?? rawUrl;
  }
}

export function parseSha256Sums(content: string, assetFilename: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match && match[2]?.trim() === assetFilename) {
      return match[1]!.toLowerCase();
    }
  }
  return null;
}

export function parseElectronBuilderSha512(
  ymlContent: string,
  assetFilename: string,
): string | null {
  const escaped = assetFilename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `url:\\s*['"]?${escaped}['"]?\\s*(?:\\r?\\n)(?:(?!\\r?\\n\\s*-\\s+url:)[\\s\\S])*?sha512:\\s*([A-Za-z0-9+/=]+)`,
  );
  const match = regex.exec(ymlContent);
  return match?.[1]?.trim() ?? null;
}

export function parseElectronBuilderSize(
  ymlContent: string,
  assetFilename: string,
): number | null {
  const escaped = assetFilename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `url:\\s*['"]?${escaped}['"]?\\s*(?:\\r?\\n)(?:(?!\\r?\\n\\s*-\\s+url:)[\\s\\S])*?size:\\s*(\\d+)`,
  );
  const match = regex.exec(ymlContent);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolveExpectedAssetName(
  version: string,
  variant: "full" | "headless",
  arch: string,
): string {
  const normArch = arch === "arm64" ? "arm64" : "x64";
  if (variant === "full") {
    const debArch = normArch === "arm64" ? "arm64" : "amd64";
    return `T3-Code-${version}-${debArch}.deb`;
  }
  return `t3-${version}-linux-${normArch}.tar.gz`;
}

/**
 * Appends path segments to `baseUrl` while preserving any query parameters (such as signed mirror tokens),
 * matching upstream T3 Code's `releaseAssetUrl` semantics.
 */
export function buildReleaseAssetUrl(baseUrl: string, ...segments: readonly string[]): string {
  const fallback = "https://github.com/pingdotgg/t3code/releases/download";
  const trimmed = baseUrl.trim() || fallback;
  try {
    const parsed = new URL(trimmed);
    parsed.pathname = [
      parsed.pathname.replace(/\/+$/, ""),
      ...segments.map((seg) => encodeURIComponent(seg)),
    ].join("/");
    return parsed.toString();
  } catch {
    return [trimmed.replace(/\/+$/, ""), ...segments.map((seg) => encodeURIComponent(seg))].join(
      "/",
    );
  }
}

export function filterAndClassifyRelease(
  rel: GithubReleasePayload,
  channel: ReleaseChannel,
  variant: "full" | "headless",
  arch: string,
): FilteredReleaseInfo | null {
  if (rel.draft) return null;

  const match = RELEASE_TAG_REGEX.exec(rel.tag_name);
  if (!match?.[1]) return null;
  const version = match[1];
  if (version.includes("-preview.")) return null;

  let itemChannel: ReleaseChannel;
  if (version.includes("-nightly.")) {
    itemChannel = "nightly";
  } else if (!rel.prerelease && !version.includes("-")) {
    itemChannel = "stable";
  } else {
    return null;
  }

  if (itemChannel !== channel) return null;

  const expectedAsset = resolveExpectedAssetName(version, variant, arch);
  let asset: GithubReleaseAsset | undefined;
  if (Array.isArray(rel.assets) && rel.assets.length > 0) {
    asset = rel.assets.find((a) => a.name === expectedAsset);
    if (!asset) return null;
  }

  return {
    version,
    tagName: rel.tag_name,
    channel: itemChannel,
    publishedAt: rel.published_at,
    notesSummary: (rel.body ?? "").slice(0, 1500),
    assetName: asset?.name ?? expectedAsset,
    assetSizeMb: asset ? roundMb(asset.size) : null,
  };
}

export function formatTransferError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts: string[] = [err.message];
  let cursor: unknown = (err as Error & { cause?: unknown }).cause;
  let depth = 0;
  while (cursor && depth < 3) {
    depth += 1;
    if (cursor instanceof Error) {
      const code = (cursor as Error & { code?: string }).code;
      const detail = code ? `${code}: ${cursor.message}` : cursor.message;
      if (detail && !parts.includes(detail)) {
        parts.push(detail);
      }
      cursor = (cursor as Error & { cause?: unknown }).cause;
    } else if (typeof cursor === "string") {
      if (!parts.includes(cursor)) parts.push(cursor);
      break;
    } else {
      break;
    }
  }
  if (parts[0] === "terminated" && parts.length > 1) {
    return `Network stream interrupted (${parts.slice(1).join(" -> ")})`;
  }
  if (parts[0] === "terminated") {
    return "Network download stream was prematurely closed by the remote server or proxy (terminated).";
  }
  return parts.join(" — ");
}

function roundMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

async function computeFileHash(
  filePath: string,
  algorithm: "sha256" | "sha512",
  encoding: "hex" | "base64",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fsSync.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest(encoding)));
  });
}

export interface ResumableDownloadOptions {
  readonly url: string;
  readonly destPath: string;
  readonly expectedSizeBytes?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly chunkTimeoutMs?: number;
  readonly preferCurl?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (info: {
    readonly downloadedBytes: number;
    readonly totalBytes: number | null;
    readonly attempt: number;
  }) => void;
  readonly onRetry?: (info: {
    readonly downloadedBytes: number;
    readonly totalBytes: number | null;
    readonly attempt: number;
    readonly reason: string;
  }) => void;
}

/**
 * Downloads a large archive directly to disk with automatic HTTP `Range` (`206 Partial Content`)
 * resume across mid-stream TCP resets, CDN stalls, or cross-border connection drops.
 */
export async function downloadArchiveResumable(opts: ResumableDownloadOptions): Promise<void> {
  const partPath = `${opts.destPath}.part`;
  await fs.rm(partPath, { force: true }).catch(() => undefined);

  let totalBytes: number | null = opts.expectedSizeBytes ?? null;
  let consecutiveStalls = 0;
  let attempt = 0;
  let lastReason = "unknown network error";
  const useCurl = opts.preferCurl ?? process.platform === "linux";

  while (attempt < MAX_RESUME_SEGMENTS) {
    if (opts.signal?.aborted) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw new Error("Download aborted");
    }
    attempt += 1;
    let beforeBytes = (await fs.stat(partPath).catch(() => null))?.size ?? 0;

    if (totalBytes !== null && beforeBytes === totalBytes && totalBytes > 0) {
      await fs.rename(partPath, opts.destPath);
      return;
    }
    if (totalBytes !== null && beforeBytes > totalBytes) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      beforeBytes = 0;
    }

    opts.onProgress?.({ downloadedBytes: beforeBytes, totalBytes, attempt });

    const outcome = useCurl
      ? await runSingleCurlSegment({
          url: opts.url,
          partPath,
          resumeFrom: beforeBytes,
          totalBytes,
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.onProgress ? { onProgress: (dl, tot) => opts.onProgress?.({ downloadedBytes: dl, totalBytes: tot, attempt }) } : {}),
        })
      : await runSingleFetchSegment({
          url: opts.url,
          partPath,
          resumeFrom: beforeBytes,
          totalBytes,
          chunkTimeoutMs: opts.chunkTimeoutMs ?? 25_000,
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.onProgress ? { onProgress: (dl, tot) => opts.onProgress?.({ downloadedBytes: dl, totalBytes: tot, attempt }) } : {}),
        });

    if (opts.signal?.aborted) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw new Error("Download aborted");
    }

    if (outcome.discoveredTotalBytes && !totalBytes) {
      totalBytes = outcome.discoveredTotalBytes;
    }

    if (outcome.fatalHttpStatus) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      throw new Error(
        `Failed to download ${path.basename(opts.destPath)} (HTTP ${outcome.fatalHttpStatus})`,
      );
    }

    if (outcome.resetRange) {
      await fs.rm(partPath, { force: true }).catch(() => undefined);
      beforeBytes = 0;
    }

    const afterBytes = (await fs.stat(partPath).catch(() => null))?.size ?? 0;
    opts.onProgress?.({ downloadedBytes: afterBytes, totalBytes, attempt });

    if (
      outcome.ok &&
      afterBytes > 0 &&
      (totalBytes === null || afterBytes === totalBytes)
    ) {
      await fs.rename(partPath, opts.destPath);
      return;
    }

    lastReason =
      outcome.error ??
      (totalBytes !== null && afterBytes !== totalBytes
        ? `incomplete body (${roundMb(afterBytes)} / ${roundMb(totalBytes)} MB)`
        : "stream closed prematurely");

    if (afterBytes >= beforeBytes + MIN_FORWARD_PROGRESS_BYTES) {
      consecutiveStalls = 0;
    } else {
      consecutiveStalls += 1;
      if (consecutiveStalls >= MAX_CONSECUTIVE_STALLS) {
        const progressHint =
          totalBytes !== null
            ? `${roundMb(afterBytes)} / ${roundMb(totalBytes)} MB`
            : `${roundMb(afterBytes)} MB`;
        throw new Error(
          `Download of ${path.basename(opts.destPath)} failed at ${progressHint} after ${attempt} attempts (${lastReason}). Check container network to GitHub Releases or configure HTTPS_PROXY / release mirror URL.`,
        );
      }
    }

    opts.onRetry?.({
      downloadedBytes: afterBytes,
      totalBytes,
      attempt: attempt + 1,
      reason: lastReason,
    });

    const backoffMs = Math.min(4000, 800 * Math.max(1, consecutiveStalls));
    await sleepWithSignal(backoffMs, opts.signal);
  }

  throw new Error(
    `Download of ${path.basename(opts.destPath)} exceeded maximum resume segments (${MAX_RESUME_SEGMENTS}): ${lastReason}`,
  );
}

interface SegmentOutcome {
  readonly ok: boolean;
  readonly error?: string;
  readonly fatalHttpStatus?: number;
  readonly resetRange?: boolean;
  readonly discoveredTotalBytes?: number | null;
}

async function runSingleCurlSegment(params: {
  readonly url: string;
  readonly partPath: string;
  readonly resumeFrom: number;
  readonly totalBytes: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly onProgress?: (downloadedBytes: number, totalBytes: number | null) => void;
}): Promise<SegmentOutcome> {
  return new Promise((resolve) => {
    const args = [
      "-fsSL",
      "--proto",
      "=https,http",
      "--proto-redir",
      "=https,http",
      "--connect-timeout",
      "20",
      "--speed-time",
      "25",
      "--speed-limit",
      "8192",
      ...(params.resumeFrom > 0 ? ["-C", String(params.resumeFrom)] : []),
      "-w",
      "%{http_code}",
      "-o",
      params.partPath,
      params.url,
    ];

    const child = spawn("curl", args, {
      env: params.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < 4096) stderr += d;
    });

    const pollTimer = setInterval(() => {
      fs.stat(params.partPath)
        .then((st) => params.onProgress?.(st.size, params.totalBytes))
        .catch(() => undefined);
    }, 400);

    const maxSegmentTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 20 * 60_000);

    const onAbort = () => {
      child.kill("SIGKILL");
    };
    if (params.signal) {
      if (params.signal.aborted) {
        child.kill("SIGKILL");
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.once("error", (err) => {
      clearInterval(pollTimer);
      clearTimeout(maxSegmentTimer);
      params.signal?.removeEventListener("abort", onAbort);
      resolve({ ok: false, error: formatTransferError(err) });
    });

    child.once("close", (code) => {
      clearInterval(pollTimer);
      clearTimeout(maxSegmentTimer);
      params.signal?.removeEventListener("abort", onAbort);
      const httpCode = Number.parseInt(stdout.trim().slice(-3), 10);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      if (httpCode === 404 || httpCode === 403 || httpCode === 401 || httpCode === 410) {
        resolve({ ok: false, fatalHttpStatus: httpCode });
        return;
      }
      if (code === 33 || httpCode === 416) {
        resolve({
          ok: false,
          resetRange: true,
          error: "server rejected HTTP Range; restarting cleanly",
        });
        return;
      }
      const cleanErr = stderr.trim().replace(/^curl:\s*/, "") || `curl exit ${code ?? -1}`;
      resolve({ ok: false, error: cleanErr });
    });
  });
}

async function runSingleFetchSegment(params: {
  readonly url: string;
  readonly partPath: string;
  readonly resumeFrom: number;
  readonly totalBytes: number | null;
  readonly chunkTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (downloadedBytes: number, totalBytes: number | null) => void;
}): Promise<SegmentOutcome> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(new Error("Download aborted"));
  if (params.signal) {
    if (params.signal.aborted) {
      return { ok: false, error: "Download aborted" };
    }
    params.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error(`stream stalled for ${Math.round(params.chunkTimeoutMs / 1000)}s`));
    }, params.chunkTimeoutMs);
  };

  try {
    resetStallTimer();
    const headers: Record<string, string> = {
      "User-Agent": "t3code-docker-gateway",
    };
    if (params.resumeFrom > 0) {
      headers["Range"] = `bytes=${params.resumeFrom}-`;
    }

    const res = await fetch(params.url, {
      headers,
      signal: controller.signal,
    });

    if (res.status === 416) {
      return { ok: false, resetRange: true, error: "HTTP 416 Range Not Satisfiable" };
    }
    if (res.status === 404 || res.status === 403 || res.status === 401 || res.status === 410) {
      return { ok: false, fatalHttpStatus: res.status };
    }
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.body) {
      return { ok: false, error: "empty response body" };
    }

    const isPartial = res.status === 206 && params.resumeFrom > 0;
    let discoveredTotal: number | null = params.totalBytes;
    const contentRange = res.headers.get("content-range");
    if (contentRange) {
      const m = /\/(\d+)$/.exec(contentRange.trim());
      if (m?.[1]) discoveredTotal = Number.parseInt(m[1], 10);
    } else {
      const cl = res.headers.get("content-length");
      if (cl && !isPartial) {
        const parsed = Number.parseInt(cl, 10);
        if (Number.isFinite(parsed) && parsed > 0) discoveredTotal = parsed;
      }
    }

    let writtenBytes = isPartial ? params.resumeFrom : 0;
    const fileStream = fsSync.createWriteStream(params.partPath, {
      flags: isPartial ? "a" : "w",
      mode: 0o644,
    });

    const nodeReadable = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    await new Promise<void>((resolve, reject) => {
      nodeReadable.on("data", (chunk: Buffer) => {
        resetStallTimer();
        writtenBytes += chunk.length;
        params.onProgress?.(writtenBytes, discoveredTotal);
      });
      nodeReadable.once("error", reject);
      fileStream.once("error", reject);
      fileStream.once("finish", () => resolve());
      nodeReadable.pipe(fileStream);
    });

    return { ok: true, discoveredTotalBytes: discoveredTotal };
  } catch (err) {
    return { ok: false, error: formatTransferError(err) };
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

type VersionTaskLogContext = Pick<TaskRunContext, "log" | "setProgress">;

export class VersionHubService implements RemoteSelfUpdateCoordinator {
  private readonly versionsDir: string;
  private readonly currentLinkPath: string;
  private readonly pinsDir: string;
  private readonly launchersFilePath: string;
  private taskManager: OperationTaskManager | null = null;
  private remoteTaskBridge: {
    taskId?: string;
    ctx: TaskRunContext;
    resolve: () => void;
    reject: (err: Error) => void;
    settledPromise?: Promise<unknown>;
  } | null = null;
  private cachedReleases: { fetchedAt: number; etag?: string; data: GithubReleasePayload[] } | null =
    null;
  private switching = false;
  private remoteUpdateActive = false;
  private remoteUpdateWasDesktopRunning = false;
  private switchProgress: VersionSwitchProgress | null = null;
  private lastOperationError: string | null = null;
  private onVersionSwitched: ((version: string | null) => Promise<void>) | null = null;
  private backgroundPrestaging = false;
  private backgroundPrestageAbort: AbortController | null = null;
  private backgroundPrestagePromise: Promise<void> | null = null;
  private backgroundPrestageTimer: ReturnType<typeof setInterval> | null = null;
  private removingVersionCount = 0;
  private lastPrestageNetworkKey = "";
  private readonly prestageFailures = new Map<
    string,
    { attempts: number; nextRetryAt: number }
  >();

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
    private readonly snapshotService: SnapshotService,
    private readonly desktopSupervisor?: DesktopSupervisor,
  ) {
    this.versionsDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions");
    this.currentLinkPath = path.join(gatewayEnv.T3CODE_HOME, "runtime", "current");
    this.pinsDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", ".gateway-pins");
    this.launchersFilePath = path.join(gatewayEnv.T3CODE_HOME, "runtime", "launchers");
    this.supervisor.setRemoteUpdateCoordinator(this);
  }

  /**
   * Self-heals `.deb` runtime slots so every `.deb` slot exposes both `t3-server-launcher` and `t3`
   * (matching upstream `pinnedRuntimePaths`), and registers cached version pins in `runtime/launchers`
   * so upstream `pruneRuntimesOnStart` never silently deletes versions retained in `/admin`.
   */
  public async initRuntimeSlots(): Promise<void> {
    try {
      const entries = await fs.readdir(this.versionsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const verDir = path.join(this.versionsDir, entry.name);
        const debLauncher = path.join(verDir, "t3-server-launcher");
        const cliEntry = path.join(verDir, "t3");
        const optDir = path.join(verDir, "opt");
        if (await fileExists(optDir)) {
          await this.createCleanDesktopServerLauncher(verDir).catch(() => undefined);
          await this.chownItemToCoderIfRoot(debLauncher);
          await this.chownItemToCoderIfRoot(cliEntry);
        } else if ((await fileExists(debLauncher)) && !(await fileExists(cliEntry))) {
          const content = await fs.readFile(debLauncher, "utf8");
          await writeFileAtomic(cliEntry, content, 0o755);
          await this.chownItemToCoderIfRoot(cliEntry);
        }
      }
      await this.syncInstalledRuntimePins();
    } catch {
      // Best-effort runtime slot initialization
    }
  }

  private async ensureSafeRuntimeHierarchy(createIfMissing: boolean): Promise<boolean> {
    const runtimeRoot = path.dirname(this.pinsDir);
    const hierarchy = [
      this.gatewayEnv.T3CODE_HOME,
      runtimeRoot,
      this.versionsDir,
      this.pinsDir,
    ];
    for (const dirPath of hierarchy) {
      const st = await fs.lstat(dirPath).catch(() => null);
      if (!st) {
        if (!createIfMissing) {
          if (dirPath === this.pinsDir) continue;
          return false;
        }
        await fs.mkdir(dirPath, { mode: 0o755 });
        await this.chownItemToCoderIfRoot(dirPath);
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Unsafe symlinked runtime directory: ${dirPath}`);
      }
    }
    return true;
  }

  /**
   * Records symlinks under `$T3CODE_HOME/runtime/.gateway-pins/<version>` into `$T3CODE_HOME/runtime/launchers`
   * so upstream `prunePinnedRuntimes` preserves every administrator-cached rollback slot until explicitly
   * deleted via `removeInstalledVersion` in `/admin`.
   */
  public async syncInstalledRuntimePins(): Promise<void> {
    await this.ensureSafeRuntimeHierarchy(true);

    const activeVersion = await this.readCurrentLinkedVersion();
    const versionEntries = await fs
      .readdir(this.versionsDir, { withFileTypes: true })
      .catch(() => []);

    const validVersions = new Set<string>();
    for (const entry of versionEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (!isExactServiceVersion(entry.name)) continue;
      const verDir = path.join(this.versionsDir, entry.name);
      const markerPath = path.join(verDir, ".install-complete");
      if (!(await fileExists(markerPath))) continue;
      const markerVal = (await fs.readFile(markerPath, "utf8").catch(() => "")).trim();
      if (markerVal !== entry.name) continue;
      if (
        this.gatewayEnv.T3GW_VARIANT === "full" &&
        entry.name !== activeVersion &&
        !(await fileExists(path.join(verDir, "t3-server-launcher")))
      ) {
        continue;
      }
      validVersions.add(entry.name);
    }

    const existingPins = await fs.readdir(this.pinsDir).catch(() => []);
    for (const pinName of existingPins) {
      if (!validVersions.has(pinName)) {
        await fs.rm(path.join(this.pinsDir, pinName), { force: true }).catch(() => undefined);
      }
    }

    const managedPinPaths: string[] = [];
    for (const ver of Array.from(validVersions).sort()) {
      const pinLink = path.join(this.pinsDir, ver);
      const t3Entry = path.join(this.versionsDir, ver, "t3");
      const targetEntry = (await fileExists(t3Entry))
        ? t3Entry
        : path.join(this.versionsDir, ver, ".install-complete");
      await this.replaceFileSymlinkAtomic(pinLink, targetEntry);
      await this.chownItemToCoderIfRoot(pinLink);
      managedPinPaths.push(pinLink);
    }

    const existingLaunchersRaw = await fs.readFile(this.launchersFilePath, "utf8").catch(() => "");
    const pinsPrefix = `${this.pinsDir}${path.sep}`;
    const externalLaunchers = existingLaunchersRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== this.pinsDir && !line.startsWith(pinsPrefix));

    const mergedLines = Array.from(new Set([...externalLaunchers, ...managedPinPaths]));
    const body = mergedLines.length > 0 ? `${mergedLines.join("\n")}\n` : "";
    const launchersStat = await fs.lstat(this.launchersFilePath).catch(() => null);
    if (launchersStat && (launchersStat.isSymbolicLink() || launchersStat.isDirectory())) {
      await fs.rm(this.launchersFilePath, { recursive: true, force: true });
    }
    await writeFileAtomic(this.launchersFilePath, body, 0o644);
    await this.chownToCoderIfRoot(this.pinsDir);
    await this.chownItemToCoderIfRoot(this.launchersFilePath);
  }

  public isSwitching(): boolean {
    return this.switching;
  }

  public setTaskManager(taskManager: OperationTaskManager): void {
    this.taskManager = taskManager;
  }

  public assertNotBusy(): void {
    const activeTask = this.taskManager?.getActiveTask("versions");
    if (this.switching) {
      const err = new Error("Another version switch operation is already in progress.") as Error & {
        statusCode?: number;
        code?: string;
        activeTaskId?: string;
      };
      err.statusCode = 409;
      if (activeTask) {
        err.code = "TASK_CONFLICT";
        err.activeTaskId = activeTask.id;
      }
      throw err;
    }
    if (activeTask) {
      const err = new Error("Another version switch operation is already in progress.") as Error & {
        statusCode?: number;
        code?: string;
        activeTaskId?: string;
      };
      err.statusCode = 409;
      err.code = "TASK_CONFLICT";
      err.activeTaskId = activeTask.id;
      throw err;
    }
  }

  public tryReserveRemoteUpdate(): boolean {
    if (this.switching || Boolean(this.taskManager?.getActiveTask("versions"))) {
      return false;
    }
    if (this.backgroundPrestaging) {
      this.backgroundPrestageAbort?.abort();
    }
    this.switching = true;
    this.remoteUpdateActive = true;
    return true;
  }

  public async waitForBackgroundPrestageSettled(): Promise<void> {
    await this.cancelBackgroundPrestageAndWait();
  }

  public releaseRemoteUpdateReservation(): void {
    if (this.remoteUpdateActive && !this.switchProgress) {
      this.remoteUpdateActive = false;
      this.switching = false;
    }
  }

  public async getExtraRequiredFreeBytes(targetVersion: string): Promise<number> {
    if (this.gatewayEnv.T3GW_VARIANT !== "full") {
      return 0;
    }
    await this.cancelBackgroundPrestageAndWait();
    const targetDir = path.join(this.versionsDir, targetVersion);
    if (await this.isFullDebSlotComplete(targetDir, targetVersion)) {
      return 0;
    }
    return this.gatewayEnv.VERSIONS_MIN_FREE_MB * 1024 * 1024;
  }

  public onUpdateAccepted(pending: PendingServiceUpdate): void {
    if (this.backgroundPrestaging) {
      this.backgroundPrestageAbort?.abort();
    }
    const knownSizeBytes = this.lookupCachedAssetSizeBytes(pending.targetVersion);
    const isFull = this.gatewayEnv.T3GW_VARIANT === "full";
    const debAlreadyCached =
      isFull &&
      fsSync.existsSync(
        path.join(this.versionsDir, pending.targetVersion, "t3-server-launcher"),
      );
    const needsDownload = isFull && !debAlreadyCached;
    this.switching = true;
    this.remoteUpdateActive = true;
    this.lastOperationError = null;
    this.switchProgress = {
      targetVersion: pending.targetVersion,
      phase: needsDownload ? "downloading" : "activating",
      percent: needsDownload ? 0 : null,
      downloadedMb: needsDownload ? 0 : null,
      totalMb: needsDownload && knownSizeBytes ? roundMb(knownSizeBytes) : null,
      attempt: 1,
    };

    if (this.taskManager && !this.taskManager.getActiveTask("versions")) {
      const { task, promise } = this.taskManager.startTask({
        domain: "versions",
        action: "versions:linked-update",
        title: `Linked Self-Update → v${pending.targetVersion}`,
        target: {
          kind: "version",
          id: pending.targetVersion,
          action: "linked-update",
        },
        initialPhase: needsDownload ? "downloading" : "activating",
        cancellable: false,
        run: async (ctx) => {
          ctx.log(
            "system",
            `[versions] Accepted upstream linked self-update v${pending.fromVersion} -> v${pending.targetVersion} (${this.gatewayEnv.T3GW_VARIANT} variant)...`,
          );
          await new Promise<void>((resolve, reject) => {
            this.remoteTaskBridge = { taskId: ctx.taskId, ctx, resolve, reject };
          });
          return { version: pending.targetVersion };
        },
      });
      if (this.remoteTaskBridge) {
        this.remoteTaskBridge.taskId = task.id;
        this.remoteTaskBridge.settledPromise = promise.catch(() => undefined);
      }
    }
  }

  public async prepareVariantSlot(
    pending: PendingServiceUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    await this.cancelBackgroundPrestageAndWait();
    const taskCtx = this.remoteTaskBridge?.ctx;
    const targetDir = path.join(this.versionsDir, pending.targetVersion);
    if (this.gatewayEnv.T3GW_VARIANT === "headless") {
      taskCtx?.log(
        "system",
        `[versions] Using upstream staged headless runtime slot for v${pending.targetVersion}.`,
      );
      await this.chownToCoderIfRoot(targetDir);
    } else if (await this.isFullDebSlotComplete(targetDir, pending.targetVersion)) {
      taskCtx?.log(
        "system",
        `[versions] Found complete pre-staged .deb runtime slot for v${pending.targetVersion}; skipping download.`,
      );
      await this.chownToCoderIfRoot(targetDir);
    } else {
      try {
        taskCtx?.log(
          "system",
          `[versions] Staging full Desktop (.deb) slot for linked self-update v${pending.targetVersion}...`,
        );
        await this.downloadAndStageVersion(
          pending.targetVersion,
          targetDir,
          signal,
          taskCtx ? { taskCtx } : undefined,
        );
      } catch (err) {
        if (!signal.aborted) {
          if (!(await fileExists(path.join(targetDir, "t3-server-launcher")))) {
            await fs.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
        const formatted = formatTransferError(err);
        throw new Error(
          `Failed to stage T3 Code Desktop (.deb) for v${pending.targetVersion}: ${formatted}`,
        );
      }
    }

    if (signal.aborted) {
      throw new Error("Download aborted");
    }

    const linkedSnapshotMode = this.configStore.get().linkedUpdateSnapshotMode;
    if (linkedSnapshotMode === "config" || linkedSnapshotMode === "full") {
      // Create pre-update snapshot OUTSIDE supervisor.withExclusiveLock (prevents AB-BA mutex deadlock)
      this.updateProgress(pending.targetVersion, "snapshotting", { percent: null });
      taskCtx?.setProgress({ phase: "snapshotting", percent: null });
      const note = `auto-pre-linked-update-${linkedSnapshotMode}-to-${pending.targetVersion}`;
      taskCtx?.log(
        "system",
        `[versions] Creating pre-update ${linkedSnapshotMode} snapshot (${note})...`,
      );
      const snap = await this.snapshotService
        .createSnapshot(
          {
            scope: linkedSnapshotMode,
            note,
          },
          {
            onProgress: (_phase, logLine) => {
              if (logLine) taskCtx?.log("system", logLine);
            },
          },
        )
        .catch(() => null);
      if (snap) {
        taskCtx?.log(
          "system",
          `[versions] Pre-update ${linkedSnapshotMode} snapshot created (${snap.id}, ${(snap.sizeBytes / (1024 * 1024)).toFixed(2)} MB).`,
        );
      } else {
        taskCtx?.log(
          "system",
          `[versions] Pre-update ${linkedSnapshotMode} snapshot skipped or unavailable; continuing.`,
        );
      }
      if (signal.aborted) {
        throw new Error("Download aborted");
      }
    } else {
      // Linked self-update already creates an atomic SQLite trial rollback backup under
      // `T3GW_DATA_DIR/supervisor/db-backup` (retained on rollback, discarded on commit).
      taskCtx?.log(
        "system",
        "[versions] Skipping pre-update snapshot archive (linkedUpdateSnapshotMode=none; native SQLite trial rollback backup is active).",
      );
    }
  }

  public async beforeTrialActivate(pending: PendingServiceUpdate): Promise<void> {
    this.updateProgress(pending.targetVersion, "activating", { percent: null });
    const taskCtx = this.remoteTaskBridge?.ctx;
    taskCtx?.setProgress({ phase: "activating", percent: null });
    const desktopState = this.desktopSupervisor?.getState();
    const isDesktopActive =
      Boolean(this.desktopSupervisor?.supported) &&
      (desktopState === "running" || desktopState === "waking");
    this.remoteUpdateWasDesktopRunning = this.remoteUpdateWasDesktopRunning || isDesktopActive;
    if (isDesktopActive) {
      taskCtx?.log("system", "[versions] Suspending active VNC desktop before trial runtime handoff...");
      await this.desktopSupervisor?.stop().catch(() => undefined);
    }

    taskCtx?.log(
      "system",
      `[versions] Activating trial runtime slot v${pending.targetVersion} and updating runtime/current symlink...`,
    );
    const targetDir = path.join(this.versionsDir, pending.targetVersion);
    await this.replaceSymlinkAtomic(this.currentLinkPath, targetDir);
    await syncT3CliBinShim(this.gatewayEnv, this.configStore.get().workerEnv).catch(
      () => undefined,
    );
    await this.onVersionSwitched?.(pending.targetVersion).catch(() => undefined);
  }

  public onLinkedUpdateLog(line: string): void {
    this.remoteTaskBridge?.ctx.log("system", line);
  }

  public onTrialMigrating(pending: PendingServiceUpdate): void {
    this.updateProgress(pending.targetVersion, "migrating", { percent: null });
    if (this.remoteTaskBridge) {
      this.remoteTaskBridge.ctx.setProgress({ phase: "migrating", percent: null });
      this.remoteTaskBridge.ctx.log(
        "system",
        `[versions] Trial v${pending.targetVersion} is running SQLite schema migrations (prepared deadline renewed)...`,
      );
    }
  }

  public async onTrialCommitted(committed: TerminalServiceUpdateOutcome): Promise<boolean> {
    const targetChannel: ReleaseChannel = committed.targetVersion.includes("-nightly.")
      ? "nightly"
      : "stable";
    if (this.configStore.get().releaseChannel !== targetChannel) {
      await this.configStore.update({ releaseChannel: targetChannel }).catch(() => undefined);
    }

    await this.syncInstalledRuntimePins().catch(() => undefined);

    const restartDesktop = this.remoteUpdateWasDesktopRunning;
    this.remoteUpdateWasDesktopRunning = false;

    const bridge = this.remoteTaskBridge;
    this.remoteTaskBridge = null;
    if (bridge) {
      bridge.ctx.log(
        "system",
        `[versions] Linked self-update committed: T3 Code v${committed.targetVersion} is now active.`,
      );
      bridge.resolve();
      await bridge.settledPromise;
    }

    this.remoteUpdateActive = false;
    this.switching = false;
    this.switchProgress = null;

    return restartDesktop;
  }

  public async onTrialReverted(outcome: TerminalServiceUpdateOutcome): Promise<boolean> {
    const prevDir = path.join(this.versionsDir, outcome.fromVersion);
    if (await fileExists(prevDir)) {
      await this.replaceSymlinkAtomic(this.currentLinkPath, prevDir).catch(() => undefined);
    }
    await syncT3CliBinShim(this.gatewayEnv, this.configStore.get().workerEnv).catch(
      () => undefined,
    );
    await this.syncInstalledRuntimePins().catch(() => undefined);
    await this.onVersionSwitched?.(outcome.fromVersion).catch(() => undefined);

    const restartDesktop = this.remoteUpdateWasDesktopRunning;
    this.remoteUpdateWasDesktopRunning = false;
    const errReason =
      outcome.reason ?? `Linked update to v${outcome.targetVersion} ${outcome.status}`;
    this.lastOperationError = errReason;

    const bridge = this.remoteTaskBridge;
    this.remoteTaskBridge = null;
    if (bridge) {
      bridge.ctx.log(
        "stderr",
        `[versions] Linked self-update to v${outcome.targetVersion} reverted (${outcome.status}): ${errReason}`,
      );
      bridge.reject(new Error(errReason));
      await bridge.settledPromise;
    }

    this.remoteUpdateActive = false;
    this.switching = false;
    this.switchProgress = null;

    return restartDesktop;
  }

  public async resumeDesktopAfterRemoteUpdate(): Promise<void> {
    if (!this.desktopSupervisor?.supported) return;
    const state = this.desktopSupervisor.getState();
    if (state === "running" || state === "waking") {
      await this.desktopSupervisor.restart().catch(() => undefined);
    } else {
      await this.desktopSupervisor.start().catch(() => undefined);
    }
  }

  public async onRemoteUpdatePausedByStop(): Promise<void> {
    this.remoteUpdateWasDesktopRunning = false;
    const bridge = this.remoteTaskBridge;
    this.remoteTaskBridge = null;
    if (bridge) {
      const taskId = bridge.taskId ?? bridge.ctx.taskId;
      this.taskManager?.abortTaskInternal(
        taskId,
        "Linked self-update paused because server stop was requested.",
      );
      bridge.resolve();
      await bridge.settledPromise;
    }
    this.remoteUpdateActive = false;
    this.switching = false;
    this.switchProgress = null;
  }

  public setOnVersionSwitched(handler: (version: string | null) => Promise<void>): void {
    this.onVersionSwitched = handler;
  }

  public startBackgroundPrestageLoop(intervalMs = 90_000): void {
    if (this.backgroundPrestageTimer) {
      clearInterval(this.backgroundPrestageTimer);
      this.backgroundPrestageTimer = null;
    }
    if (this.gatewayEnv.T3GW_VARIANT !== "full") {
      return;
    }
    const timer = setInterval(() => {
      if (!this.backgroundPrestageTimer) return;
      void this.reconcileBackgroundStagedFullDebSlots().catch(() => undefined);
    }, intervalMs);
    timer.unref?.();
    this.backgroundPrestageTimer = timer;
  }

  public stopBackgroundPrestageLoop(): void {
    if (this.backgroundPrestageTimer) {
      clearInterval(this.backgroundPrestageTimer);
      this.backgroundPrestageTimer = null;
    }
    if (this.backgroundPrestageAbort) {
      this.backgroundPrestageAbort.abort();
    }
  }

  private async cancelBackgroundPrestageAndWait(): Promise<void> {
    if (this.backgroundPrestageAbort) {
      this.backgroundPrestageAbort.abort();
    }
    if (this.backgroundPrestagePromise) {
      await this.backgroundPrestagePromise.catch(() => undefined);
    }
  }

  /**
   * Upgrades upstream `stageLatest()` CLI-only slots under `$T3CODE_HOME/runtime/versions/<ver>`
   * into complete unpacked `.deb` Desktop + Web slots in the background on `:latest` (`full` variant),
   * without disrupting `/admin` switch progress or racing foreground switches.
   */
  public async reconcileBackgroundStagedFullDebSlots(): Promise<string[]> {
    if (
      this.gatewayEnv.T3GW_VARIANT !== "full" ||
      Boolean(this.gatewayEnv.T3_BIN_PATH) ||
      this.switching ||
      this.remoteUpdateActive ||
      this.backgroundPrestaging ||
      this.removingVersionCount > 0
    ) {
      return [];
    }

    const cfg = this.configStore.get();
    const networkKey = JSON.stringify([
      cfg.releaseBaseUrl,
      cfg.workerEnv.httpProxy,
      cfg.workerEnv.httpsProxy,
      cfg.workerEnv.noProxy,
    ]);
    if (networkKey !== this.lastPrestageNetworkKey) {
      this.lastPrestageNetworkKey = networkKey;
      this.prestageFailures.clear();
    }

    const abortController = new AbortController();
    this.backgroundPrestaging = true;
    this.backgroundPrestageAbort = abortController;
    const upgraded: string[] = [];

    const runPass = async (): Promise<void> => {
      const safeHierarchy = await this.ensureSafeRuntimeHierarchy(false).catch(() => false);
      if (!safeHierarchy) {
        return;
      }

      const activeVerRaw =
        (await this.readCurrentLinkedVersion()) ?? this.supervisor.getActiveVersion();
      const activeVer =
        activeVerRaw && isExactServiceVersion(activeVerRaw) ? activeVerRaw : null;
      if (!activeVer) {
        return;
      }

      const entries = await fs
        .readdir(this.versionsDir, { withFileTypes: true })
        .catch(() => []);
      const now = Date.now();
      const candidates: string[] = [];

      for (const entry of entries) {
        if (
          abortController.signal.aborted ||
          this.switching ||
          this.remoteUpdateActive ||
          this.removingVersionCount > 0
        ) {
          return;
        }
        const ver = entry.name;
        if (ver.startsWith(".") || !isExactServiceVersion(ver)) continue;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;

        const verDir = path.join(this.versionsDir, ver);
        const verStat = await fs.lstat(verDir).catch(() => null);
        if (!verStat || !verStat.isDirectory() || verStat.isSymbolicLink()) continue;

        const markerPath = path.join(verDir, ".install-complete");
        const markerStat = await fs.lstat(markerPath).catch(() => null);
        if (!markerStat || !markerStat.isFile() || markerStat.isSymbolicLink()) continue;

        const markerText = (await fs.readFile(markerPath, "utf8").catch(() => "")).trim();
        if (markerText !== ver) continue;

        if (await this.isFullDebSlotComplete(verDir, ver)) {
          this.prestageFailures.delete(ver);
          continue;
        }

        if (compareExactServiceVersions(ver, activeVer) <= 0) {
          continue;
        }

        const failure = this.prestageFailures.get(ver);
        if (failure) {
          if (failure.attempts >= PRESTAGE_MAX_ATTEMPTS) continue;
          if (now < failure.nextRetryAt) continue;
        }

        candidates.push(ver);
      }

      if (candidates.length === 0) {
        return;
      }

      candidates.sort((a, b) => compareExactServiceVersions(b, a));

      const minFreeBytes = this.gatewayEnv.VERSIONS_MIN_FREE_MB * 1024 * 1024;

      for (const ver of candidates) {
        if (
          abortController.signal.aborted ||
          this.switching ||
          this.remoteUpdateActive ||
          this.removingVersionCount > 0
        ) {
          return;
        }

        const st = await fs.statfs(this.versionsDir).catch(() => null);
        if (!st) {
          return;
        }
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        if (freeBytes < minFreeBytes) {
          return;
        }

        const targetDir = path.join(this.versionsDir, ver);
        if (await this.isFullDebSlotComplete(targetDir, ver)) {
          this.prestageFailures.delete(ver);
          continue;
        }

        this.supervisor.logs.push(
          "system",
          `[version-hub] Background pre-staging full .deb for upstream staged slot v${ver}...`,
        );

        try {
          await this.downloadAndStageVersion(ver, targetDir, abortController.signal, {
            silentBackground: true,
          });
          this.prestageFailures.delete(ver);
          upgraded.push(ver);
          this.supervisor.logs.push(
            "system",
            `[version-hub] Background pre-staging full .deb completed for upstream staged slot v${ver}.`,
          );
        } catch (err) {
          if (abortController.signal.aborted) {
            return;
          }
          const prev = this.prestageFailures.get(ver);
          const attempts = (prev?.attempts ?? 0) + 1;
          this.prestageFailures.set(ver, {
            attempts,
            nextRetryAt: Date.now() + PRESTAGE_RETRY_BACKOFF_MS,
          });
          const secrets = extractRuntimeSecrets(this.configStore.get());
          const formatted = sanitizeLogLine(formatTransferError(err), secrets, 512);
          this.supervisor.logs.push(
            "system",
            `[version-hub] Warning: background pre-staging full .deb for upstream staged slot v${ver} failed (attempt ${attempts}/${PRESTAGE_MAX_ATTEMPTS}): ${formatted}`,
          );
        }
      }
    };

    const passPromise = runPass().finally(() => {
      if (this.backgroundPrestagePromise === passPromise) {
        this.backgroundPrestagePromise = null;
      }
      if (this.backgroundPrestageAbort === abortController) {
        this.backgroundPrestageAbort = null;
      }
      this.backgroundPrestaging = false;
    });
    this.backgroundPrestagePromise = passPromise;
    await passPromise;
    return upgraded;
  }

  public async getOverview(
    forceRefresh = false,
    opts?: { readonly cachedRemoteOnly?: boolean },
  ): Promise<VersionsOverview> {
    const cfg = this.configStore.get();
    const channel = cfg.releaseChannel;
    const activeVersion =
      (await this.readCurrentLinkedVersion()) ?? (await this.supervisor.detectInstalledVersion());
    const installedVersions = await this.listInstalledVersions(activeVersion);
    const installedSet = new Set(installedVersions.map((v) => v.version));

    let releases: GithubReleasePayload[] = [];
    let remoteFetchError: string | null = null;
    if (opts?.cachedRemoteOnly && !forceRefresh) {
      releases = this.cachedReleases?.data ?? [];
    } else {
      try {
        releases = await this.fetchRemoteReleases(forceRefresh);
      } catch (err) {
        const secrets = extractRuntimeSecrets(this.configStore.get());
        remoteFetchError = sanitizeLogLine(formatTransferError(err), secrets, 512);
      }
    }
    const remoteReleases: ReleaseItem[] = [];

    for (const rel of releases) {
      const filtered = filterAndClassifyRelease(
        rel,
        channel,
        this.gatewayEnv.T3GW_VARIANT,
        process.arch,
      );
      if (!filtered) continue;

      remoteReleases.push({
        ...filtered,
        installed: installedSet.has(filtered.version),
        active: activeVersion === filtered.version,
      });

      if (remoteReleases.length >= 15) break;
    }

    const newestRemote = remoteReleases[0]?.version ?? null;
    const updateAvailable =
      newestRemote && newestRemote !== activeVersion ? newestRemote : null;

    return {
      channel,
      linkedUpdateSnapshotMode: cfg.linkedUpdateSnapshotMode,
      activeVersion,
      installedVersions,
      remoteReleases,
      updateAvailable,
      switching: this.switching,
      switchProgress: this.switchProgress,
      lastOperationError: this.lastOperationError,
      remoteFetchError,
      activeTask: this.taskManager?.getActiveTask("versions") ?? null,
      lastTask: this.taskManager?.getLatestTask("versions") ?? null,
    };
  }

  /**
   * Starts a non-blocking background version download & hot-switch task so browser requests
   * behind Nginx / OpenResty / Cloudflare reverse proxies never hit 60s/100s gateway timeouts.
   */
  public async startInstallAndSwitchVersion(input: {
    readonly version: string;
    readonly createSnapshotBeforeSwitch?: boolean;
    readonly snapshotMode?: PreSwitchSnapshotMode;
  }): Promise<VersionsOverview> {
    this.prepareSwitchLock(input.version);
    try {
      if (this.taskManager && !this.taskManager.getActiveTask("versions")) {
        this.taskManager.startTask({
          domain: "versions",
          action: "versions:switch",
          title: `Switch T3 Code → v${input.version}`,
          target: { kind: "version", id: input.version, action: "switch" },
          initialPhase: "downloading",
          cancellable: false,
          run: async (ctx) => {
            await this.executeSwitchPipeline(input, ctx);
            return { version: input.version };
          },
        });
      } else {
        void this.executeSwitchPipeline(input).catch(() => undefined);
      }
    } catch (err) {
      this.switching = false;
      this.switchProgress = null;
      throw err;
    }
    return this.getOverview(false, { cachedRemoteOnly: true });
  }

  /**
   * Downloads (if not cached), verifies cryptographic checksum, creates a pre-switch snapshot,
   * atomically flips `runtime/current`, and rolls back automatically if the health probe fails.
   */
  public async installAndSwitchVersion(input: {
    readonly version: string;
    readonly createSnapshotBeforeSwitch?: boolean;
    readonly snapshotMode?: PreSwitchSnapshotMode;
  }): Promise<VersionsOverview> {
    this.assertNotBusy();
    await this.cancelBackgroundPrestageAndWait();
    this.prepareSwitchLock(input.version);
    try {
      if (this.taskManager && !this.taskManager.getActiveTask("versions")) {
        const { promise } = this.taskManager.startTask({
          domain: "versions",
          action: "versions:switch",
          title: `Switch T3 Code → v${input.version}`,
          target: { kind: "version", id: input.version, action: "switch" },
          initialPhase: "downloading",
          cancellable: false,
          run: async (ctx) => {
            await this.executeSwitchPipeline(input, ctx);
            return { version: input.version };
          },
        });
        await promise;
      } else {
        await this.executeSwitchPipeline(input);
      }
    } catch (err) {
      this.switching = false;
      this.switchProgress = null;
      throw err;
    }
    return this.getOverview(false);
  }

  private prepareSwitchLock(version: string): void {
    this.assertNotBusy();
    if (!isExactServiceVersion(version)) {
      const err = new Error(`Invalid version identifier: ${version}`) as Error & {
        statusCode?: number;
      };
      err.statusCode = 400;
      throw err;
    }

    if (this.backgroundPrestaging) {
      this.backgroundPrestageAbort?.abort();
    }

    const knownSizeBytes = this.lookupCachedAssetSizeBytes(version);
    this.switching = true;
    this.lastOperationError = null;
    this.switchProgress = {
      targetVersion: version,
      phase: "downloading",
      percent: 0,
      downloadedMb: 0,
      totalMb: knownSizeBytes ? roundMb(knownSizeBytes) : null,
      attempt: 1,
    };
  }

  private updateProgress(
    targetVersion: string,
    phase: VersionSwitchPhase,
    patch?: Partial<Omit<VersionSwitchProgress, "targetVersion" | "phase">>,
  ): void {
    const prev = this.switchProgress;
    this.switchProgress = {
      targetVersion,
      phase,
      percent: patch?.percent !== undefined ? patch.percent : (prev?.percent ?? null),
      downloadedMb:
        patch?.downloadedMb !== undefined ? patch.downloadedMb : (prev?.downloadedMb ?? null),
      totalMb: patch?.totalMb !== undefined ? patch.totalMb : (prev?.totalMb ?? null),
      attempt: patch?.attempt ?? prev?.attempt ?? 1,
    };
  }

  private async executeSwitchPipeline(
    input: {
      readonly version: string;
      readonly createSnapshotBeforeSwitch?: boolean;
      readonly snapshotMode?: PreSwitchSnapshotMode;
    },
    taskCtx?: VersionTaskLogContext,
  ): Promise<void> {
    try {
      const variant = this.gatewayEnv.T3GW_VARIANT;
      taskCtx?.log(
        "system",
        `[versions] Preparing switch to T3 Code v${input.version} (${variant} variant)...`,
      );
      await this.cancelBackgroundPrestageAndWait();
      const targetDir = path.join(this.versionsDir, input.version);
      const markerPath = path.join(targetDir, ".install-complete");
      const alreadyInstalled =
        (await fileExists(markerPath)) &&
        (await fs.readFile(markerPath, "utf8")).trim() === input.version &&
        (this.gatewayEnv.T3GW_VARIANT !== "full" ||
          (await this.isFullDebSlotComplete(targetDir, input.version)));

      if (!alreadyInstalled) {
        const freeMb = await getFreeDiskMb(this.gatewayEnv.T3CODE_HOME);
        if (freeMb !== null && freeMb < this.gatewayEnv.VERSIONS_MIN_FREE_MB) {
          throw new Error(
            `Insufficient free disk space: ${freeMb} MB available, need at least ${this.gatewayEnv.VERSIONS_MIN_FREE_MB} MB.`,
          );
        }
        if (freeMb !== null) {
          taskCtx?.log(
            "system",
            `[versions] Disk space check passed (${freeMb} MB free, minimum required ${this.gatewayEnv.VERSIONS_MIN_FREE_MB} MB).`,
          );
        }
        await this.downloadAndStageVersion(
          input.version,
          targetDir,
          undefined,
          taskCtx ? { taskCtx } : undefined,
        );
      } else {
        taskCtx?.log(
          "system",
          `[versions] Found verified local runtime slot for v${input.version}; skipping download.`,
        );
      }

      const snapshotScope = resolvePreSwitchSnapshotScope(input);
      if (snapshotScope) {
        this.updateProgress(input.version, "snapshotting", { percent: null });
        taskCtx?.setProgress({ phase: "snapshotting", percent: null });
        const note = `auto-pre-switch-${snapshotScope}-to-${input.version}`;
        taskCtx?.log(
          "system",
          `[versions] Creating pre-switch ${snapshotScope} snapshot (${note})...`,
        );
        const snap = await this.snapshotService
          .createSnapshot(
            {
              scope: snapshotScope,
              note,
            },
            {
              onProgress: (_phase, logLine) => {
                if (logLine) taskCtx?.log("system", logLine);
              },
            },
          )
          .catch(() => null);
        if (snap) {
          taskCtx?.log(
            "system",
            `[versions] Pre-switch ${snapshotScope} snapshot created (${snap.id}, ${(snap.sizeBytes / (1024 * 1024)).toFixed(2)} MB).`,
          );
        } else {
          taskCtx?.log(
            "system",
            `[versions] Pre-switch ${snapshotScope} snapshot skipped or unavailable; continuing.`,
          );
        }
      } else {
        taskCtx?.log("system", "[versions] Pre-switch snapshot skipped (default fast switch).");
      }

      this.updateProgress(input.version, "activating", { percent: null });
      taskCtx?.setProgress({ phase: "activating", percent: null });
      await this.activateVersionWithRollback(input.version, targetDir, 45_000, taskCtx);
      const doneMsg = `[versions] Successfully switched active T3 Code runtime to v${input.version}.`;
      this.supervisor.logs.push("system", doneMsg);
      taskCtx?.log("system", doneMsg);
    } catch (err) {
      const secrets = extractRuntimeSecrets(this.configStore.get());
      const formatted = sanitizeLogLine(formatTransferError(err), secrets, 1024);
      this.lastOperationError = formatted;
      this.supervisor.logs.push(
        "system",
        `[versions] Version switch to v${input.version} failed: ${formatted}`,
      );
      throw new Error(formatted);
    } finally {
      this.switching = false;
      this.switchProgress = null;
    }
  }

  public async removeInstalledVersion(version: string): Promise<VersionsOverview> {
    if (this.switching || Boolean(this.taskManager?.getActiveTask("versions"))) {
      const err = new Error("Cannot delete versions while a version switch is in progress.") as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }
    await this.cancelBackgroundPrestageAndWait();
    if (this.switching || Boolean(this.taskManager?.getActiveTask("versions"))) {
      const err = new Error("Cannot delete versions while a version switch is in progress.") as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }
    const active = await this.readCurrentLinkedVersion();
    if (active === version) {
      const err = new Error("Cannot delete the currently active version.") as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }
    if (!isExactServiceVersion(version)) {
      const err = new Error("Invalid version name") as Error & {
        statusCode?: number;
      };
      err.statusCode = 400;
      throw err;
    }
    this.removingVersionCount += 1;
    try {
      const safeHierarchy = await this.ensureSafeRuntimeHierarchy(false);
      if (safeHierarchy) {
        const dir = path.join(this.versionsDir, version);
        await fs.rm(dir, { recursive: true, force: true });
        this.prestageFailures.delete(version);
        await this.syncInstalledRuntimePins().catch(() => undefined);
      }
      return this.getOverview(false);
    } finally {
      this.removingVersionCount = Math.max(0, this.removingVersionCount - 1);
    }
  }

  public async activateVersionWithRollback(
    targetVersion: string,
    targetDir: string,
    healthTimeoutMs = 45_000,
    taskCtx?: VersionTaskLogContext,
  ): Promise<void> {
    const previousTarget = await this.readSymlinkRaw(this.currentLinkPath);
    const previousVersion = await this.readCurrentLinkedVersion();
    let wasDesktopRunning =
      Boolean(this.desktopSupervisor?.supported) &&
      (this.desktopSupervisor?.getState() === "running" ||
        this.desktopSupervisor?.getState() === "waking");

    taskCtx?.log(
      "system",
      `[versions] Entering maintenance mode and stopping active runtime${previousVersion ? ` (v${previousVersion})` : ""}...`,
    );

    let switchedOk = false;
    await this.supervisor.runInMaintenance(
      "updating",
      async () => {
        const innerState = this.desktopSupervisor?.getState();
        if (
          Boolean(this.desktopSupervisor?.supported) &&
          (innerState === "running" || innerState === "waking")
        ) {
          wasDesktopRunning = true;
          taskCtx?.log("system", "[versions] Suspending active VNC desktop before runtime swap...");
          await this.desktopSupervisor?.stop().catch(() => undefined);
        }
        if (
          this.gatewayEnv.T3GW_VARIANT === "full" &&
          !(await this.isFullDebSlotComplete(targetDir, targetVersion))
        ) {
          await this.downloadAndStageVersion(
            targetVersion,
            targetDir,
            undefined,
            taskCtx ? { taskCtx } : undefined,
          );
        }
        taskCtx?.log(
          "system",
          `[versions] Updating runtime/current symlink to v${targetVersion} and syncing CLI shims...`,
        );
        await this.replaceSymlinkAtomic(this.currentLinkPath, targetDir);
        await syncT3CliBinShim(this.gatewayEnv, this.configStore.get().workerEnv).catch(
          () => undefined,
        );
        await this.syncInstalledRuntimePins().catch(() => undefined);
        await this.supervisor.syncManualVersionSelection(targetVersion);
        await this.onVersionSwitched?.(targetVersion).catch(() => undefined);
      },
      true,
    );

    taskCtx?.log(
      "system",
      `[versions] Probing /.well-known/t3/environment readiness for v${targetVersion} (timeout ${Math.round(healthTimeoutMs / 1000)}s)...`,
    );
    switchedOk = await this.supervisor.waitForHealthy(healthTimeoutMs);

    if (!switchedOk) {
      const rollbackMsg = `[versions] Version ${targetVersion} failed health probe! Rolling back to ${previousVersion ?? "previous runtime"}...`;
      this.supervisor.logs.push("system", rollbackMsg);
      taskCtx?.log("stderr", rollbackMsg);
      if (previousTarget) {
        await this.supervisor.runInMaintenance(
          "updating",
          async () => {
            await this.replaceSymlinkAtomic(this.currentLinkPath, previousTarget);
            await syncT3CliBinShim(this.gatewayEnv, this.configStore.get().workerEnv).catch(
              () => undefined,
            );
            await this.syncInstalledRuntimePins().catch(() => undefined);
            await this.supervisor.syncManualVersionSelection(previousVersion);
            await this.onVersionSwitched?.(previousVersion).catch(() => undefined);
          },
          true,
        );
        const restoredHealthy = await this.supervisor.waitForHealthy(20_000);
        taskCtx?.log(
          "system",
          restoredHealthy
            ? `[versions] Rollback complete: restored runtime ${previousVersion ?? "previous"} is healthy.`
            : `[versions] Rollback symlink restored to ${previousVersion ?? "previous"} (waiting for background recovery).`,
        );
      }
      if (wasDesktopRunning) {
        taskCtx?.log("system", "[versions] Resuming VNC desktop after rollback...");
        await this.resumeDesktopAfterRemoteUpdate();
      }
      throw new Error(
        `Version ${targetVersion} failed readiness health check within ${Math.round(healthTimeoutMs / 1000)}s and was automatically rolled back.`,
      );
    }

    taskCtx?.log("system", `[versions] Readiness probe succeeded for T3 Code v${targetVersion}.`);
    if (wasDesktopRunning) {
      taskCtx?.log("system", "[versions] Resuming VNC desktop on new runtime...");
      await this.resumeDesktopAfterRemoteUpdate();
    }
  }

  private lookupCachedAssetSizeBytes(version: string): number | null {
    if (!this.cachedReleases) return null;
    const assetName = resolveExpectedAssetName(
      version,
      this.gatewayEnv.T3GW_VARIANT,
      process.arch,
    );
    const rel = this.cachedReleases.data.find(
      (r) => r.tag_name.replace(/^v/, "") === version,
    );
    const asset = rel?.assets?.find((a) => a.name === assetName);
    return asset?.size ?? null;
  }

  private buildOutboundTransferEnv(): NodeJS.ProcessEnv {
    const workerEnv = this.configStore.get().workerEnv;
    const httpProxy = workerEnv.httpProxy || process.env.HTTP_PROXY || process.env.http_proxy;
    const httpsProxy =
      workerEnv.httpsProxy ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      httpProxy;
    const noProxy = mergeNoProxy(workerEnv.noProxy || process.env.NO_PROXY || process.env.no_proxy);

    return {
      PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: "/tmp",
      LANG: "C.UTF-8",
      ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
      ...(process.env.SSL_CERT_DIR ? { SSL_CERT_DIR: process.env.SSL_CERT_DIR } : {}),
      ...(process.env.CURL_CA_BUNDLE ? { CURL_CA_BUNDLE: process.env.CURL_CA_BUNDLE } : {}),
      ...(process.env.NODE_EXTRA_CA_CERTS
        ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }
        : {}),
      ...(httpProxy ? { HTTP_PROXY: httpProxy, http_proxy: httpProxy } : {}),
      ...(httpsProxy ? { HTTPS_PROXY: httpsProxy, https_proxy: httpsProxy } : {}),
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    };
  }

  private hasConfiguredOutboundProxy(): boolean {
    const workerEnv = this.configStore.get().workerEnv;
    return Boolean(
      workerEnv.httpProxy ||
        workerEnv.httpsProxy ||
        process.env.HTTPS_PROXY ||
        process.env.HTTP_PROXY,
    );
  }

  private async fetchTextResilient(
    url: string,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    let lastErr: unknown = null;

    if (!(process.platform === "linux" && this.hasConfiguredOutboundProxy())) {
      for (let i = 0; i < 3; i += 1) {
        if (signal?.aborted) {
          throw new Error("Download aborted");
        }
        try {
          const timeoutSig = AbortSignal.timeout(25_000);
          const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
          const res = await fetch(url, {
            headers: {
              "User-Agent": "t3code-docker-gateway",
              ...(extraHeaders ?? {}),
            },
            signal: combinedSig,
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          return await res.text();
        } catch (err) {
          if (signal?.aborted) {
            throw new Error("Download aborted");
          }
          lastErr = err;
          if (err instanceof Error && /^HTTP 4\d\d$/.test(err.message)) {
            break;
          }
          await sleepWithSignal(600 * (i + 1), signal);
        }
      }
    }

    if (process.platform === "linux") {
      return await this.fetchTextViaCurl(url, extraHeaders, signal);
    }

    throw new Error(
      `Failed to fetch ${redactUrlForDiagnostics(url)}: ${formatTransferError(lastErr)}`,
    );
  }

  private async fetchTextViaCurl(
    url: string,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Download aborted"));
        return;
      }
      const headerArgs: string[] = [];
      for (const [k, v] of Object.entries(extraHeaders ?? {})) {
        headerArgs.push("-H", `${k}: ${v}`);
      }
      const args = [
        "-fsSL",
        "--proto",
        "=https,http",
        "--proto-redir",
        "=https,http",
        "--connect-timeout",
        "15",
        "--max-time",
        "45",
        "--retry",
        "2",
        "--retry-delay",
        "1",
        "-H",
        "User-Agent: t3code-docker-gateway",
        ...headerArgs,
        url,
      ];
      const child = spawn("curl", args, {
        env: this.buildOutboundTransferEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const onAbort = () => {
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        stdout += d;
      });
      child.stderr.on("data", (d: string) => {
        if (stderr.length < 4096) stderr += d;
      });
      child.once("error", (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.once("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          reject(new Error("Download aborted"));
        } else if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(stderr.trim() || `curl exit ${code ?? -1}`));
        }
      });
    });
  }

  private async downloadAndStageVersion(
    version: string,
    targetDir: string,
    signal?: AbortSignal,
    options?: {
      readonly silentBackground?: boolean;
      readonly taskCtx?: VersionTaskLogContext;
    },
  ): Promise<void> {
    const silentBackground = options?.silentBackground === true;
    const taskCtx = silentBackground ? undefined : options?.taskCtx;
    const baseUrl =
      this.configStore.get().releaseBaseUrl ||
      "https://github.com/pingdotgg/t3code/releases/download";
    const assetName = resolveExpectedAssetName(
      version,
      this.gatewayEnv.T3GW_VARIANT,
      process.arch,
    );

    // Stage downloads & unpack inside 0700 root-owned T3GW_DATA_DIR/.staging to prevent TOCTOU races
    const stagingRoot = path.join(this.gatewayEnv.T3GW_DATA_DIR, ".staging");
    await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    await this.ensureSafeRuntimeHierarchy(true);
    const stageDir = path.join(
      stagingRoot,
      `ver-${version}-${crypto.randomBytes(4).toString("hex")}`,
    );
    await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });

    try {
      // 1. Fetch lightweight checksum manifest FIRST (fails fast & discovers exact byte size)
      let expectedSha512: string | null = null;
      let expectedSha256: string | null = null;
      let expectedSizeBytes: number | null = this.lookupCachedAssetSizeBytes(version);

      if (assetName.endsWith(".deb")) {
        const ymlPrefix = version.includes("-nightly.") ? "nightly" : "latest";
        const ymlName =
          process.arch === "arm64" ? `${ymlPrefix}-linux-arm64.yml` : `${ymlPrefix}-linux.yml`;
        taskCtx?.setProgress({ phase: "downloading", percent: 0 });
        taskCtx?.log(
          "system",
          `[versions] Fetching release checksum manifest (${ymlName}) for v${version}...`,
        );
        const ymlText = await this.fetchTextResilient(
          buildReleaseAssetUrl(baseUrl, `v${version}`, ymlName),
          undefined,
          signal,
        );
        expectedSha512 = parseElectronBuilderSha512(ymlText, assetName);
        if (!expectedSha512) {
          throw new Error(`Asset ${assetName} not found in release v${version} ${ymlName}`);
        }
        const ymlSize = parseElectronBuilderSize(ymlText, assetName);
        if (ymlSize) expectedSizeBytes = ymlSize;
      } else {
        taskCtx?.setProgress({ phase: "downloading", percent: 0 });
        taskCtx?.log(
          "system",
          `[versions] Fetching release checksum manifest (SHA256SUMS) for v${version}...`,
        );
        const sumsText = await this.fetchTextResilient(
          buildReleaseAssetUrl(baseUrl, `v${version}`, "SHA256SUMS"),
          undefined,
          signal,
        );
        expectedSha256 = parseSha256Sums(sumsText, assetName);
        if (!expectedSha256) {
          throw new Error(`Asset ${assetName} not found in release v${version} SHA256SUMS`);
        }
      }

      // 2. Stream archive directly to disk with automatic HTTP Range resume
      const archivePath = path.join(stageDir, assetName);
      const assetUrl = buildReleaseAssetUrl(baseUrl, `v${version}`, assetName);
      if (!silentBackground) {
        const downloadStartMsg = `[versions] Downloading ${assetName}${expectedSizeBytes ? ` (${roundMb(expectedSizeBytes)} MB)` : ""}...`;
        this.supervisor.logs.push("system", downloadStartMsg);
        taskCtx?.log("system", downloadStartMsg);
        this.updateProgress(version, "downloading", {
          downloadedMb: 0,
          totalMb: expectedSizeBytes ? roundMb(expectedSizeBytes) : null,
          percent: 0,
          attempt: 1,
        });
        taskCtx?.setProgress({ phase: "downloading", percent: 0 });
      }

      let lastLoggedBucket = 0;
      let lastReportedPct: number | null = 0;

      await downloadArchiveResumable({
        url: assetUrl,
        destPath: archivePath,
        expectedSizeBytes,
        env: this.buildOutboundTransferEnv(),
        ...(signal ? { signal } : {}),
        onProgress: ({ downloadedBytes, totalBytes, attempt }) => {
          if (silentBackground) return;
          const dlMb = roundMb(downloadedBytes);
          const totMb = totalBytes ? roundMb(totalBytes) : null;
          const pct =
            totalBytes && totalBytes > 0
              ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
              : null;
          this.updateProgress(version, "downloading", {
            downloadedMb: dlMb,
            totalMb: totMb,
            percent: pct,
            attempt,
          });
          if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            taskCtx?.setProgress({ phase: "downloading", percent: pct });
          }
          if (pct !== null) {
            const bucket = Math.floor(pct / 10) * 10;
            if (bucket >= 10 && bucket > lastLoggedBucket) {
              lastLoggedBucket = bucket;
              taskCtx?.log(
                "system",
                `[versions] Download progress: ${pct}% (${dlMb.toFixed(1)}${totMb !== null ? ` / ${totMb.toFixed(1)}` : ""} MB)`,
              );
            }
          }
        },
        onRetry: ({ downloadedBytes, totalBytes, attempt, reason }) => {
          if (signal?.aborted) return;
          const logTag = silentBackground ? "[version-hub]" : "[versions]";
          const retryMsg = `${logTag} Download interrupted at ${roundMb(downloadedBytes)}${totalBytes ? ` / ${roundMb(totalBytes)}` : ""} MB (${reason}); resuming via HTTP Range (attempt #${attempt})...`;
          this.supervisor.logs.push("system", retryMsg);
          if (!silentBackground) {
            this.updateProgress(version, "downloading", { attempt });
            taskCtx?.log("system", retryMsg);
          }
        },
      });

      // 3. Stream cryptographic checksum verification from disk (zero memory spike)
      if (signal?.aborted) {
        throw new Error("Download aborted");
      }
      if (!silentBackground) {
        this.updateProgress(version, "verifying", { percent: 100 });
        taskCtx?.setProgress({ phase: "verifying", percent: 100 });
      }
      if (expectedSha512) {
        taskCtx?.log(
          "system",
          `[versions] Verifying SHA-512 cryptographic digest for ${assetName}...`,
        );
        const actualSha512 = await computeFileHash(archivePath, "sha512", "base64");
        if (actualSha512 !== expectedSha512) {
          throw new Error(
            `SHA-512 mismatch for ${assetName}: expected ${expectedSha512}, got ${actualSha512}`,
          );
        }
        taskCtx?.log("system", `[versions] SHA-512 digest verified for ${assetName}.`);
      } else if (expectedSha256) {
        taskCtx?.log(
          "system",
          `[versions] Verifying SHA-256 cryptographic digest for ${assetName}...`,
        );
        const actualSha256 = await computeFileHash(archivePath, "sha256", "hex");
        if (actualSha256 !== expectedSha256) {
          throw new Error(
            `SHA-256 mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`,
          );
        }
        taskCtx?.log("system", `[versions] SHA-256 digest verified for ${assetName}.`);
      }

      // 4. Unpack into isolated root-only staging directory, then publish atomically into versionsDir
      if (signal?.aborted) {
        throw new Error("Download aborted");
      }
      if (!silentBackground) {
        this.updateProgress(version, "extracting", { percent: null });
        taskCtx?.setProgress({ phase: "extracting", percent: null });
        taskCtx?.log(
          "system",
          `[versions] Extracting ${assetName} into isolated staging slot...`,
        );
      }
      const unpackDir = path.join(stageDir, "unpacked");
      await fs.mkdir(unpackDir, { recursive: true, mode: 0o755 });

      if (assetName.endsWith(".deb")) {
        const res = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
          const child = spawn("dpkg-deb", ["-x", archivePath, unpackDir], {
            stdio: ["ignore", "ignore", "pipe"],
          });
          let stderr = "";
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (d: string) => {
            if (stderr.length < 4096) stderr += d;
          });
          const onAbort = () => child.kill("SIGKILL");
          signal?.addEventListener("abort", onAbort, { once: true });
          child.once("error", (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          });
          child.once("close", (code) => {
            signal?.removeEventListener("abort", onAbort);
            resolve({ code: code ?? 1, stderr });
          });
        });
        if (signal?.aborted) {
          throw new Error("Download aborted");
        }
        if (res.code !== 0) {
          throw new Error(`dpkg-deb extraction failed: ${res.stderr}`);
        }
        await this.createCleanDesktopServerLauncher(unpackDir);
        taskCtx?.log(
          "system",
          `[versions] Generated desktop server launcher shim (t3-server-launcher) for v${version}.`,
        );
      } else {
        await tar.x({
          file: archivePath,
          cwd: unpackDir,
          strip: 1,
        });
      }

      if (signal?.aborted) {
        throw new Error("Download aborted");
      }

      await fs.chmod(unpackDir, 0o755).catch(() => undefined);
      await writeFileAtomic(path.join(unpackDir, ".install-complete"), `${version}\n`);

      if (signal?.aborted) {
        throw new Error("Download aborted");
      }

      // Stage on destination filesystem (`versionsDir/.staging-slot-*`) while still root-owned (`0700` across EXDEV copy)
      // so `coder` cannot tamper during cross-mount copy, and final swap is atomic.
      if (!(await this.ensureSafeRuntimeHierarchy(false))) {
        throw new Error(`Unsafe runtime directory hierarchy: ${this.versionsDir}`);
      }
      const sameFsStage = path.join(
        this.versionsDir,
        `.staging-slot-${version}-${crypto.randomBytes(4).toString("hex")}`,
      );
      const previousSlotBackup = path.join(
        this.versionsDir,
        `.cli-bak-${version}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
      );
      try {
        const movedSameFs = await fs
          .rename(unpackDir, sameFsStage)
          .then(() => true)
          .catch(() => false);
        if (!movedSameFs) {
          // Exclusive mkdir (no `recursive: true`) in 0700 root:root mode prevents pre-planted symlink/dir races
          await fs.mkdir(sameFsStage, { mode: 0o700 });
          await fs.cp(unpackDir, sameFsStage, { recursive: true, dereference: false });
          await fs.chmod(sameFsStage, 0o755).catch(() => undefined);
        }
        await this.chownToCoderIfRoot(sameFsStage);

        if (signal?.aborted) {
          throw new Error("Download aborted");
        }

        const existingTargetStat = await fs.lstat(targetDir).catch(() => null);
        if (existingTargetStat) {
          await fs.rename(targetDir, previousSlotBackup);
        }
        try {
          await fs.rename(sameFsStage, targetDir);
        } catch (renameErr) {
          const backupStillExists = Boolean(await fs.lstat(previousSlotBackup).catch(() => null));
          const targetExists = Boolean(await fs.lstat(targetDir).catch(() => null));
          if (backupStillExists && !targetExists) {
            await fs.rename(previousSlotBackup, targetDir).catch(() => undefined);
          }
          throw renameErr;
        }
      } finally {
        await fs.rm(sameFsStage, { recursive: true, force: true }).catch(() => undefined);
        await fs.rm(previousSlotBackup, { recursive: true, force: true }).catch(() => undefined);
      }
      await this.syncInstalledRuntimePins().catch(() => undefined);
      taskCtx?.log(
        "system",
        `[versions] Published isolated runtime slot v${version} and synced runtime launcher pins.`,
      );
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async chownToCoderIfRoot(targetPath: string): Promise<void> {
    await chownPathToCoderIfRoot(targetPath, this.gatewayEnv.CODER_USER, true);
  }

  private async chownItemToCoderIfRoot(targetPath: string): Promise<void> {
    await chownPathToCoderIfRoot(targetPath, this.gatewayEnv.CODER_USER, false);
  }

  /**
   * Creates a clean `t3-server-launcher` inside an unpacked `.deb` slot matching T3's official
   * `DesktopCliShim.ts` (`direct` mode) across all channels (`T3 Code (Beta)`, `T3 Code (Nightly)`, `T3 Code`).
   */
  private async createCleanDesktopServerLauncher(unpackedRoot: string): Promise<void> {
    const optRoot = path.join(unpackedRoot, "opt");
    let appDir: string | null = null;
    let exeName = "t3code";

    const entries = await fs.readdir(optRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(optRoot, entry.name);
      for (const candidateExe of ["t3code", "t3-code", "t3-code-nightly"]) {
        if (await fileExists(path.join(dir, candidateExe))) {
          appDir = dir;
          exeName = candidateExe;
          break;
        }
      }
      if (appDir) break;
    }
    if (!appDir) {
      throw new Error("Unpacked .deb does not contain an executable under opt/*");
    }

    const hasServerAsar = await fileExists(path.join(appDir, "resources", "server.asar"));
    const asarName = hasServerAsar ? "server.asar" : "app.asar";
    const relApp = path.posix.join("opt", path.basename(appDir));
    const relExe = path.posix.join(relApp, exeName);
    const relEntry = path.posix.join(relApp, "resources", asarName, "apps/server/dist/bin.mjs");

    const launcherSh = [
      "#!/bin/sh",
      'slot_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
      'export T3CODE_CLI_PATH="${slot_dir}/$(basename "$0")"',
      "export ELECTRON_RUN_AS_NODE=1",
      `exec "\${slot_dir}/${relExe}" "\${slot_dir}/${relEntry}" "$@"`,
      "",
    ].join("\n");
    await writeFileAtomic(path.join(unpackedRoot, "t3-server-launcher"), launcherSh, 0o755);
    await writeFileAtomic(path.join(unpackedRoot, "t3"), launcherSh, 0o755);
  }

  private async isFullDebSlotComplete(slotDir: string, expectedVersion: string): Promise<boolean> {
    const markerPath = path.join(slotDir, ".install-complete");
    const launcherPath = path.join(slotDir, "t3-server-launcher");
    const optDir = path.join(slotDir, "opt");
    if (
      !(await fileExists(markerPath)) ||
      !(await fileExists(launcherPath)) ||
      !(await fileExists(optDir))
    ) {
      return false;
    }
    const marker = (await fs.readFile(markerPath, "utf8").catch(() => "")).trim();
    if (marker !== expectedVersion) return false;
    const t3Entry = path.join(slotDir, "t3");
    if (!(await fileExists(t3Entry))) {
      const body = await fs.readFile(launcherPath, "utf8");
      await writeFileAtomic(t3Entry, body, 0o755);
      await this.chownItemToCoderIfRoot(t3Entry);
    }
    return true;
  }

  private async listInstalledVersions(activeVersion: string | null) {
    try {
      const entries = await fs.readdir(this.versionsDir, { withFileTypes: true });
      const results: Array<{
        version: string;
        installedAt: string;
        sizeMb: number;
        active: boolean;
      }> = [];

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const verDir = path.join(this.versionsDir, entry.name);
        const marker = path.join(verDir, ".install-complete");
        if (!(await fileExists(marker))) continue;
        if (
          this.gatewayEnv.T3GW_VARIANT === "full" &&
          entry.name !== activeVersion &&
          !(await fileExists(path.join(verDir, "t3-server-launcher")))
        ) {
          continue;
        }
        const stat = await fs.stat(marker);
        const sizeBytes = await this.estimateDirSize(verDir, 6);
        results.push({
          version: entry.name,
          installedAt: stat.mtime.toISOString(),
          sizeMb: Math.max(1, Math.round(sizeBytes / (1024 * 1024))),
          active: entry.name === activeVersion,
        });
      }
      return results.sort((a, b) => b.installedAt.localeCompare(a.installedAt));
    } catch {
      return [];
    }
  }

  private async estimateDirSize(dir: string, depth: number): Promise<number> {
    if (depth < 0) return 0;
    let total = 0;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isFile()) {
          const st = await fs.stat(full);
          total += st.size;
        } else if (e.isDirectory()) {
          total += await this.estimateDirSize(full, depth - 1);
        }
      }
    } catch {
      // Ignore
    }
    return total;
  }

  private async readCurrentLinkedVersion(): Promise<string | null> {
    const target = await this.readSymlinkRaw(this.currentLinkPath);
    if (!target) return null;
    return path.basename(target);
  }

  private async readSymlinkRaw(linkPath: string): Promise<string | null> {
    try {
      return await fs.readlink(linkPath);
    } catch {
      return null;
    }
  }

  private async replaceSymlinkAtomic(linkPath: string, targetPath: string): Promise<void> {
    const parentDir = path.dirname(linkPath);
    await fs.mkdir(parentDir, { recursive: true, mode: 0o755 });
    await this.chownItemToCoderIfRoot(parentDir);
    const tmpLink = `${linkPath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    await fs.rm(tmpLink, { force: true }).catch(() => undefined);
    await fs.symlink(targetPath, tmpLink, process.platform === "win32" ? "junction" : "dir");
    await this.chownItemToCoderIfRoot(tmpLink);
    await fs.rename(tmpLink, linkPath);
  }

  private async replaceFileSymlinkAtomic(linkPath: string, targetPath: string): Promise<void> {
    const parentDir = path.dirname(linkPath);
    await fs.mkdir(parentDir, { recursive: true, mode: 0o755 });
    await this.chownItemToCoderIfRoot(parentDir);
    const tmpLink = `${linkPath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    await fs.rm(tmpLink, { force: true }).catch(() => undefined);
    await fs.symlink(targetPath, tmpLink, "file");
    await this.chownItemToCoderIfRoot(tmpLink);
    await fs.rename(tmpLink, linkPath);
  }

  private async fetchRemoteReleases(forceRefresh: boolean): Promise<GithubReleasePayload[]> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedReleases &&
      now - this.cachedReleases.fetchedAt < RELEASE_CACHE_TTL_MS
    ) {
      return this.cachedReleases.data;
    }

    const url = "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=30";

    if (!(process.platform === "linux" && this.hasConfiguredOutboundProxy())) {
      try {
        const headers: Record<string, string> = {
          Accept: "application/vnd.github+json",
          "User-Agent": "t3code-docker-gateway",
        };
        if (!forceRefresh && this.cachedReleases?.etag) {
          headers["If-None-Match"] = this.cachedReleases.etag;
        }
        const res = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(20_000),
        });
        if (res.status === 304 && this.cachedReleases) {
          this.cachedReleases.fetchedAt = now;
          return this.cachedReleases.data;
        }
        if (res.ok) {
          const data = (await res.json()) as GithubReleasePayload[];
          const etag = res.headers.get("etag") ?? undefined;
          this.cachedReleases = {
            fetchedAt: now,
            ...(etag ? { etag } : {}),
            data,
          };
          return data;
        }
      } catch {
        // Fall through to curl fallback on Linux
      }
    }

    if (process.platform === "linux") {
      try {
        const raw = await this.fetchTextViaCurl(url, {
          Accept: "application/vnd.github+json",
        });
        const data = JSON.parse(raw) as GithubReleasePayload[];
        this.cachedReleases = { fetchedAt: now, data };
        return data;
      } catch (err) {
        if (this.cachedReleases) return this.cachedReleases.data;
        throw err;
      }
    }

    if (this.cachedReleases) return this.cachedReleases.data;
    throw new Error("Failed to fetch GitHub Releases metadata");
  }
}
