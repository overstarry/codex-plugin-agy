import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../plugin.json", import.meta.url);
let pluginVersion = "1.0.0";
try {
  const manifest = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));
  if (typeof manifest?.version === "string" && manifest.version.trim()) {
    pluginVersion = manifest.version.trim();
  }
} catch {
  // Keep fallback version.
}

const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin for Antigravity",
  name: "Antigravity",
  version: pluginVersion
};

const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

const DEFAULT_POOL_IDLE_TTL_MS = 15 * 60 * 1000;

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = new Error(message);
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

export class SpawnedCodexAppServerClient {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitResolved = false;
    this.exitError = null;
    this.notificationHandler = null;
    this.transport = "direct";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  isAlive() {
    return !this.closed && !this.exitResolved && Boolean(this.proc) && !this.proc.killed && this.proc.exitCode === null;
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  request(method, params) {
    if (this.closed || this.exitResolved) {
      return Promise.reject(new Error("codex app-server client is closed."));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed || this.exitResolved) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.sendMessage({
        id: message.id,
        error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
      });
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(
          createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error)
        );
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(message);
    }
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }

  async initialize() {
    this.proc = spawn("codex", ["app-server"], {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32" ? (process.env.SHELL || true) : false,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;

    if (this.readline) {
      this.readline.close();
    }

    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      setTimeout(() => {
        if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
          if (process.platform === "win32") {
            try {
              terminateProcessTree(this.proc.pid);
            } catch {
              // Best-effort cleanup inside unref'd timer.
            }
          } else {
            this.proc.kill("SIGTERM");
          }
        }
      }, 50).unref?.();
    }

    await this.exitPromise;
  }
}

/**
 * In-process warm pool for `codex app-server` clients, owned by the long-lived MCP server.
 * - Reuses one warm client per canonical workspace path for sequential requests.
 * - Transparently spawns a dedicated client when the pooled client is busy (concurrent jobs).
 * - Automatically reaps idle pooled clients after `idleTtlMs` and closes all clients on shutdown.
 */
export class AppServerPool {
  constructor(options = {}) {
    this.idleTtlMs = Number.isFinite(options.idleTtlMs) ? options.idleTtlMs : DEFAULT_POOL_IDLE_TTL_MS;
    this.entries = new Map();
    this.ephemeralClients = new Set();
  }

  normalizeKey(cwd) {
    const resolved = path.resolve(cwd);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  }

  clearIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  scheduleIdleTimer(key, entry) {
    this.clearIdleTimer(entry);
    if (this.idleTtlMs <= 0) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy && this.entries.get(key) === entry) {
        this.entries.delete(key);
        entry.client.close().catch(() => {});
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  hasWarmClient(cwd) {
    const entry = this.entries.get(this.normalizeKey(cwd));
    return Boolean(entry && entry.client.isAlive());
  }

  getStats() {
    let warmCount = 0;
    let busyCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.client.isAlive()) {
        warmCount += 1;
        if (entry.busy) {
          busyCount += 1;
        }
      }
    }
    return {
      warmCount,
      busyCount,
      ephemeralCount: this.ephemeralClients.size
    };
  }

  async acquire(cwd, options = {}) {
    const key = this.normalizeKey(cwd);
    const usePool = options.pooled !== false;

    if (usePool) {
      const existing = this.entries.get(key);
      if (existing && existing.client.isAlive() && !existing.busy) {
        this.clearIdleTimer(existing);
        existing.busy = true;
        existing.client.stderr = "";
        return {
          client: existing.client,
          transport: "pooled",
          release: async ({ discard = false } = {}) => {
            existing.client.setNotificationHandler(null);
            existing.busy = false;
            if (discard || !existing.client.isAlive()) {
              this.clearIdleTimer(existing);
              if (this.entries.get(key) === existing) {
                this.entries.delete(key);
              }
              await existing.client.close().catch(() => {});
              return;
            }
            this.scheduleIdleTimer(key, existing);
          }
        };
      }

      if (!existing || !existing.client.isAlive()) {
        if (existing) {
          this.clearIdleTimer(existing);
          this.entries.delete(key);
        }
        const client = new SpawnedCodexAppServerClient(cwd, options);
        client.transport = "pooled";
        const entry = { client, busy: true, idleTimer: null };
        this.entries.set(key, entry);
        try {
          await client.initialize();
        } catch (error) {
          if (this.entries.get(key) === entry) {
            this.entries.delete(key);
          }
          await client.close().catch(() => {});
          throw error;
        }
        return {
          client,
          transport: "pooled",
          release: async ({ discard = false } = {}) => {
            client.setNotificationHandler(null);
            entry.busy = false;
            if (discard || !client.isAlive()) {
              this.clearIdleTimer(entry);
              if (this.entries.get(key) === entry) {
                this.entries.delete(key);
              }
              await client.close().catch(() => {});
              return;
            }
            this.scheduleIdleTimer(key, entry);
          }
        };
      }
    }

    // Pooled slot is busy or caller requested an isolated client: spawn dedicated client.
    const client = new SpawnedCodexAppServerClient(cwd, options);
    this.ephemeralClients.add(client);
    try {
      await client.initialize();
    } catch (error) {
      this.ephemeralClients.delete(client);
      await client.close().catch(() => {});
      throw error;
    }

    return {
      client,
      transport: "direct",
      release: async () => {
        client.setNotificationHandler(null);
        this.ephemeralClients.delete(client);
        await client.close().catch(() => {});
      }
    };
  }

  async closeAll() {
    const closes = [];
    for (const entry of this.entries.values()) {
      this.clearIdleTimer(entry);
      closes.push(entry.client.close().catch(() => {}));
    }
    this.entries.clear();

    for (const client of this.ephemeralClients) {
      closes.push(client.close().catch(() => {}));
    }
    this.ephemeralClients.clear();

    await Promise.all(closes);
  }
}

const defaultPool = new AppServerPool();

export function getDefaultAppServerPool() {
  return defaultPool;
}

export async function closeDefaultAppServerPool() {
  await defaultPool.closeAll();
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    const client = new SpawnedCodexAppServerClient(cwd, options);
    await client.initialize();
    return client;
  }
}
