import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/**
 * Installs a cross-platform fake `codex` CLI (with `codex.cmd` shim on Windows)
 * that implements the Codex app-server JSON-RPC 2.0 protocol for deterministic offline tests.
 */
export function installFakeCodex(binDir, behavior = "ok") {
  fs.mkdirSync(binDir, { recursive: true });
  const statePath = path.join(binDir, "fake-codex-state.json");
  const jsScriptPath = path.join(binDir, "fake-codex.cjs");
  const unixEntryPath = path.join(binDir, "codex");
  const winCmdPath = path.join(binDir, "codex.cmd");

  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const STATE_PATH = ${JSON.stringify(statePath)};
const BEHAVIOR = ${JSON.stringify(behavior)};
const timers = new Map();

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return {
      nextThreadId: 1,
      nextTurnId: 1,
      appServerStarts: 0,
      threads: [],
      requests: [],
      interrupts: []
    };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.118.0-fake\\n");
  process.exit(0);
}

if (args[0] === "app-server" && args[1] === "--help") {
  process.stdout.write("Codex app-server (fake)\\n");
  process.exit(0);
}

if (args[0] !== "app-server") {
  process.stderr.write("Unsupported fake codex command: " + args.join(" ") + "\\n");
  process.exit(1);
}

const initialState = loadState();
initialState.appServerStarts += 1;
saveState(initialState);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed);
  if (message.id === undefined) return;

  const state = loadState();
  state.requests.push({ method: message.method, params: message.params || {} });

  switch (message.method) {
    case "initialize": {
      saveState(state);
      send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
      return;
    }

    case "account/read": {
      saveState(state);
      if (BEHAVIOR === "logged-out") {
        send({ id: message.id, result: { account: null, requiresOpenaiAuth: true } });
      } else {
        send({
          id: message.id,
          result: {
            account: { type: "chatgpt", email: "dev@example.com", planType: "plus" },
            requiresOpenaiAuth: true
          }
        });
      }
      return;
    }

    case "config/read": {
      saveState(state);
      send({ id: message.id, result: { config: { model_provider: "openai" }, origins: {} } });
      return;
    }

    case "thread/start": {
      const threadId = "thread-" + state.nextThreadId++;
      const thread = {
        id: threadId,
        cwd: message.params?.cwd || process.cwd(),
        ephemeral: Boolean(message.params?.ephemeral),
        name: null,
        updatedAt: Date.now()
      };
      state.threads.push(thread);
      saveState(state);
      send({ id: message.id, result: { thread } });
      return;
    }

    case "thread/name/set": {
      const thread = state.threads.find((t) => t.id === message.params?.threadId);
      if (thread) {
        thread.name = message.params?.name || null;
      }
      saveState(state);
      send({ id: message.id, result: {} });
      return;
    }

    case "thread/resume": {
      const thread = state.threads.find((t) => t.id === message.params?.threadId) || {
        id: message.params?.threadId || "thread-resumed",
        cwd: message.params?.cwd || process.cwd(),
        ephemeral: false,
        name: "Codex Companion Task: resumed"
      };
      saveState(state);
      send({ id: message.id, result: { thread } });
      return;
    }

    case "thread/list": {
      const search = message.params?.searchTerm || "";
      const data = [...state.threads]
        .reverse()
        .filter((t) => !search || (t.name && t.name.includes(search)));
      saveState(state);
      send({ id: message.id, result: { data } });
      return;
    }

    case "review/start": {
      const turnId = "turn-" + state.nextTurnId++;
      const threadId = message.params.threadId;
      saveState(state);
      send({ id: message.id, result: { turn: { id: turnId, status: "inProgress" }, reviewThreadId: threadId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      send({
        method: "item/started",
        params: { threadId, turnId, item: { id: "item-1", type: "enteredReviewMode", review: "local changes" } }
      });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "item-2",
            type: "exitedReviewMode",
            review: "P1: Guard against empty input in src/index.js:12."
          }
        }
      });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }

    case "turn/start": {
      const turnId = "turn-" + state.nextTurnId++;
      const threadId = message.params.threadId;
      const inputText = message.params?.input?.[0]?.text || "";
      const hasOutputSchema = Boolean(message.params?.outputSchema);
      saveState(state);

      send({ id: message.id, result: { turn: { id: turnId, status: "inProgress" } } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });

      if (BEHAVIOR === "slow" || inputText.includes("[SLOW_TASK]")) {
        const timer = setTimeout(() => {
          timers.delete(turnId);
          send({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: "msg-slow", type: "agentMessage", phase: "final_answer", text: "Slow task finished." }
            }
          });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
        }, 5000);
        timers.set(turnId, { timer, threadId });
        return;
      }

      let finalText = "Task completed on " + threadId + " for: " + inputText.slice(0, 80);

      if (hasOutputSchema) {
        finalText = JSON.stringify({
          verdict: "needs-attention",
          summary: "Found a high-severity missing guard.",
          findings: [
            {
              severity: "low",
              title: "Minor logging gap",
              body: "Errors are swallowed without context.",
              file: "src/app.js",
              line_start: 20,
              line_end: 22,
              confidence: 0.7,
              recommendation: "Log error details."
            },
            {
              severity: "high",
              title: "Missing null check",
              body: "Dereferencing payload without validating it first.",
              file: "src/app.js",
              line_start: 5,
              line_end: 8,
              confidence: 0.95,
              recommendation: "Validate payload before property access."
            }
          ],
          next_steps: ["Add input validation before shipping."]
        });
      } else if (BEHAVIOR === "stop-block") {
        finalText = "BLOCK: Missing null check in src/app.js:5";
      } else if (BEHAVIOR === "stop-allow") {
        finalText = "ALLOW: No blocking issues found.";
      }

      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { id: "msg-1", type: "agentMessage", phase: "final_answer", text: finalText }
        }
      });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }

    case "turn/interrupt": {
      const turnId = message.params?.turnId;
      state.interrupts.push(message.params || {});
      saveState(state);
      const pending = timers.get(turnId);
      if (pending) {
        clearTimeout(pending.timer);
        timers.delete(turnId);
        send({ id: message.id, result: {} });
        send({
          method: "turn/completed",
          params: { threadId: pending.threadId, turn: { id: turnId, status: "interrupted" } }
        });
        return;
      }
      send({ id: message.id, result: {} });
      return;
    }

    default: {
      saveState(state);
      send({ id: message.id, error: { code: -32601, message: "Unknown method: " + message.method } });
    }
  }
});
`;

  fs.writeFileSync(jsScriptPath, source, "utf8");
  fs.writeFileSync(unixEntryPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsScriptPath}" "$@"\n`, "utf8");
  try {
    fs.chmodSync(unixEntryPath, 0o755);
  } catch {
    // chmod may be a no-op on Windows.
  }
  fs.writeFileSync(winCmdPath, `@echo off\r\n"${process.execPath}" "${jsScriptPath}" %*\r\n`, "utf8");

  return {
    statePath,
    readState() {
      return fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null;
    }
  };
}
