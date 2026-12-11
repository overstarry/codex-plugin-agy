import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex } from "./fake-codex-fixture.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const MCP_SERVER_PATH = path.join(REPO_ROOT, "plugins", "codex", "scripts", "mcp-server.mjs");

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", shell: false });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test User"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export function run(x) {\n  return x.value;\n}\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "initial commit"]);
  // Make working tree dirty for review tests.
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export function run(x) {\n  return x.value + 1;\n}\n", "utf8");
}

class McpTestClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method}. stderr=${this.stderr}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callTool(name, args) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.equal(res.error, undefined, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`);
    return res.result;
  }

  async close() {
    this.rl.close();
    this.proc.stdin.end();
    await new Promise((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve();
        return;
      }
      this.proc.once("exit", resolve);
      setTimeout(resolve, 3_000).unref?.();
    });
  }
}

function startMcpTestClient(envOverrides = {}) {
  const proc = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: path.join(REPO_ROOT, "plugins", "codex"),
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  return new McpTestClient(proc);
}

test("MCP server: initialize, tools/list, setup, review, adversarial review, rescue, resume, transfer, and warm pool reuse", async (t) => {
  const root = createTempDir("codex-agy-mcp-");
  const binDir = path.join(root, "bin");
  const dataDir = path.join(root, "plugin-data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir);

  const fake = installFakeCodex(binDir, "ok");
  const pathEnv = `${binDir}${path.delimiter}${process.env.PATH || ""}`;
  const client = startMcpTestClient({
    PATH: pathEnv,
    PLUGIN_DATA: dataDir
  });

  t.after(async () => {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Handshake & tool discovery
  const initRes = await client.request("initialize", {
    protocolVersion: "2025-03-26",
    clientInfo: { name: "test-harness", version: "1.0.0" },
    capabilities: {}
  });
  assert.equal(initRes.result.protocolVersion, "2025-03-26");
  assert.equal(initRes.result.serverInfo.name, "codex-companion");
  client.notify("notifications/initialized", {});

  const listRes = await client.request("tools/list");
  const toolNames = listRes.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, [
    "codex_setup",
    "codex_review",
    "codex_adversarial_review",
    "codex_rescue",
    "codex_resume_candidate",
    "codex_job_status",
    "codex_job_result",
    "codex_job_cancel",
    "codex_transfer"
  ]);

  // 2. Setup check & review gate toggle
  const setupRes = await client.callTool("codex_setup", {
    cwd: repoDir,
    enable_review_gate: true
  });
  assert.equal(setupRes.isError, false);
  assert.equal(setupRes.structuredContent.ready, true);
  assert.equal(setupRes.structuredContent.reviewGateEnabled, true);
  assert.match(setupRes.content[0].text, /ChatGPT login active for dev@example.com/);

  // 3. Standard native review
  const reviewRes = await client.callTool("codex_review", { cwd: repoDir });
  assert.equal(reviewRes.isError, false);
  assert.match(reviewRes.content[0].text, /P1: Guard against empty input/);

  // 4. Adversarial review (verifies severity ordering: high before low)
  const advRes = await client.callTool("codex_adversarial_review", {
    cwd: repoDir,
    focus: "Check null safety"
  });
  assert.equal(advRes.isError, false);
  const advText = advRes.content[0].text;
  assert.match(advText, /Verdict: needs-attention/);
  assert.ok(advText.indexOf("[high] Missing null check") < advText.indexOf("[low] Minor logging gap"));

  // 5. Rescue task + resume candidate + resume_last
  const rescue1 = await client.callTool("codex_rescue", {
    cwd: repoDir,
    prompt: "Fix the null dereference",
    model: "spark",
    effort: "medium"
  });
  assert.equal(rescue1.isError, false);
  const firstThreadId = rescue1.structuredContent.threadId;
  assert.ok(firstThreadId);
  assert.match(rescue1.content[0].text, new RegExp(`codex resume ${firstThreadId}`));

  const candidate = await client.callTool("codex_resume_candidate", { cwd: repoDir });
  assert.equal(candidate.structuredContent.available, true);
  assert.equal(candidate.structuredContent.candidate.threadId, firstThreadId);

  const rescue2 = await client.callTool("codex_rescue", {
    cwd: repoDir,
    resume_last: true,
    prompt: "Add unit test for the fix"
  });
  assert.equal(rescue2.isError, false);
  assert.equal(rescue2.structuredContent.threadId, firstThreadId);

  // 6. Transfer Antigravity transcript.jsonl into a persistent Codex thread
  const transcriptPath = path.join(root, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ userInput: { items: [{ text: "Help me refactor auth middleware" }] } }),
      JSON.stringify({ plannerResponse: { response: "Updated src/auth.js to validate JWT expiry." } })
    ].join("\n") + "\n",
    "utf8"
  );
  const transferRes = await client.callTool("codex_transfer", {
    cwd: repoDir,
    transcript_path: transcriptPath,
    summary: "Auth middleware JWT validation complete; next step is rate limiting."
  });
  assert.equal(transferRes.isError, false);
  assert.equal(transferRes.structuredContent.mode, "handoff-thread");
  assert.match(transferRes.content[0].text, /codex resume thread-/);

  // 7. Verify warm pool reused a single app-server process across all sequential requests!
  const fakeState = fake.readState();
  assert.equal(fakeState.appServerStarts, 1, "Sequential calls should reuse one warm pooled app-server");
  const modelReq = fakeState.requests.find((r) => r.method === "turn/start" && r.params.model === "gpt-5.3-codex-spark");
  assert.ok(modelReq, "Alias 'spark' should normalize to 'gpt-5.3-codex-spark'");
});

test("MCP server: background job launch, status check, and clean cancellation via turn/interrupt", async (t) => {
  const root = createTempDir("codex-agy-bg-");
  const binDir = path.join(root, "bin");
  const dataDir = path.join(root, "plugin-data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir);

  const fake = installFakeCodex(binDir, "ok");
  const pathEnv = `${binDir}${path.delimiter}${process.env.PATH || ""}`;
  const client = startMcpTestClient({
    PATH: pathEnv,
    PLUGIN_DATA: dataDir
  });

  t.after(async () => {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await client.request("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0.0" }, capabilities: {} });

  // Launch a slow background task
  const bgLaunch = await client.callTool("codex_rescue", {
    cwd: repoDir,
    prompt: "[SLOW_TASK] Run long migration check",
    background: true
  });
  assert.equal(bgLaunch.isError, false);
  const jobId = bgLaunch.structuredContent.jobId;
  assert.ok(jobId);

  // Wait for turn/start to register turnId before cancelling (cold spawn on Windows can take ~1s)
  let statusRes = null;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    statusRes = await client.callTool("codex_job_status", { cwd: repoDir, job_id: jobId });
    if (statusRes.structuredContent.job.turnId) {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(statusRes.structuredContent.job.status, "running");
  assert.ok(statusRes.structuredContent.job.turnId, "Expected running background job to record turnId");

  // Cancel the background job and verify turn/interrupt was delivered
  const cancelRes = await client.callTool("codex_job_cancel", { cwd: repoDir, job_id: jobId });
  assert.equal(cancelRes.isError, false);
  assert.equal(cancelRes.structuredContent.status, "cancelled");
  assert.equal(cancelRes.structuredContent.turnInterrupted, true);

  // Ensure cancelled status is not overwritten when the interrupted promise settles
  await new Promise((r) => setTimeout(r, 200));
  const resultRes = await client.callTool("codex_job_result", { cwd: repoDir, job_id: jobId });
  assert.equal(resultRes.structuredContent.job.status, "cancelled");
  assert.ok(fake.readState().interrupts.length >= 1, "Expected turn/interrupt to be sent to fake codex");
});

test("MCP server: foreground soft timeout auto-promotes to background and status wait clamps timeout_ms", async (t) => {
  const root = createTempDir("codex-agy-timeout-");
  const binDir = path.join(root, "bin");
  const dataDir = path.join(root, "plugin-data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir);

  installFakeCodex(binDir, "ok");
  const pathEnv = `${binDir}${path.delimiter}${process.env.PATH || ""}`;
  const client = startMcpTestClient({
    PATH: pathEnv,
    PLUGIN_DATA: dataDir,
    CODEX_AGY_FOREGROUND_TIMEOUT_MS: "500"
  });

  t.after(async () => {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await client.request("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0.0" }, capabilities: {} });

  // Foreground call on a slow (5s) task should auto-promote to background after 500ms instead of failing
  const rescueRes = await client.callTool("codex_rescue", {
    cwd: repoDir,
    prompt: "[SLOW_TASK] Long analysis",
    background: false
  });
  assert.equal(rescueRes.isError, false);
  assert.equal(rescueRes.structuredContent.promotedToBackground, true);
  const jobId = rescueRes.structuredContent.jobId;
  assert.ok(jobId);

  // Waiting with an oversized timeout_ms (240000) should clamp to <= 120000 and wake immediately when job finishes
  const waited = await client.callTool("codex_job_status", {
    cwd: repoDir,
    job_id: jobId,
    wait: true,
    timeout_ms: 240000
  });
  assert.equal(waited.isError, false);
  assert.equal(waited.structuredContent.timeoutMs, 120000);
  assert.equal(waited.structuredContent.timeoutClamped, true);
  assert.equal(waited.structuredContent.job.status, "completed");

  const finalRes = await client.callTool("codex_job_result", { cwd: repoDir, job_id: jobId });
  assert.match(finalRes.content[0].text, /Slow task finished/);
});
