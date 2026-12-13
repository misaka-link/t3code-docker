import { EventEmitter } from "node:events";
import { sanitizeLogLine } from "../security/log-sanitizer.js";

export interface LogEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly stream: "stdout" | "stderr" | "system";
  readonly line: string;
}

export type LogSanitizer = (rawLine: string) => string;

export class LogRingBuffer {
  private readonly entries: LogEntry[] = [];
  private nextId = 1;
  private readonly emitter = new EventEmitter();
  private sanitizer: LogSanitizer;

  public constructor(
    private readonly capacity = 2000,
    sanitizer?: LogSanitizer,
  ) {
    this.emitter.setMaxListeners(100);
    this.sanitizer = sanitizer ?? ((raw) => sanitizeLogLine(raw));
  }

  public setSanitizer(sanitizer: LogSanitizer): void {
    this.sanitizer = sanitizer;
  }

  public push(stream: LogEntry["stream"], rawChunk: string): void {
    const normalized = rawChunk.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    for (const rawLine of lines) {
      if (!rawLine.trim() && lines.length > 1) continue;
      const line = this.sanitizer(rawLine);
      if (!line.trim() && lines.length > 1) continue;
      this.appendEntry(stream, line);
    }
  }

  /**
   * Appends a single pre-split line (still passed through the configured sanitizer).
   */
  public pushLine(stream: LogEntry["stream"], rawLine: string): LogEntry | null {
    const line = this.sanitizer(rawLine);
    if (!line.trim()) return null;
    return this.appendEntry(stream, line);
  }

  private appendEntry(stream: LogEntry["stream"], line: string): LogEntry {
    const entry: LogEntry = {
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      stream,
      line,
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.shift();
    }
    this.emitter.emit("entry", entry);
    return entry;
  }

  public snapshot(limit = 300): LogEntry[] {
    if (limit >= this.entries.length) {
      return [...this.entries];
    }
    return this.entries.slice(this.entries.length - limit);
  }

  public snapshotSince(afterId: number, limit = 500): LogEntry[] {
    if (afterId <= 0) {
      return this.snapshot(limit);
    }
    const filtered = this.entries.filter((entry) => entry.id > afterId);
    if (filtered.length <= limit) {
      return filtered;
    }
    return filtered.slice(filtered.length - limit);
  }

  public get length(): number {
    return this.entries.length;
  }

  public subscribe(listener: (entry: LogEntry) => void): () => void {
    this.emitter.on("entry", listener);
    return () => {
      this.emitter.off("entry", listener);
    };
  }

  public clear(): void {
    this.entries.length = 0;
  }
}
