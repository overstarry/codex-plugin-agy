import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex } from "./fake-codex-fixture.mjs";
import { setConfig } from "../plugins/codex/scripts/lib/state.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const STOP_HOOK_PATH = path.join(REPO_ROOT, "plugins", "codex", "scripts", "stop-review-gate-hook.mjs");

function runStopHook(payload, envOverrides = {}) {
  const result = spawnSync(process.execPath, [STOP_HOOK_PATH], {
    cwd: path.join(REPO_ROOT, "plugins", "codex"),
    env: { ...process.env, ...envOverrides },
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(result.status, 0, `Stop hook failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

test("Stop hook: allows when disabled, continuationActive=true, or non-NO_TOOL_CALL termination", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-hook-allow-"));
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Disabled by default -> allow
  const res1 = runStopHook({ cwd: workDir, terminationReason: "NO_TOOL_CALL" }, { PLUGIN_DATA: dataDir });
  assert.deepEqual(res1, { decision: "allow" });

  // Enable gate, then verify continuationActive prevents infinite loop
  process.env.PLUGIN_DATA = dataDir;
  setConfig(workDir, "stopReviewGate", true);
  delete process.env.PLUGIN_DATA;

  const res2 = runStopHook(
    { cwd: workDir, terminationReason: "NO_TOOL_CALL", continuationActive: true },
    { PLUGIN_DATA: dataDir }
  );
  assert.deepEqual(res2, { decision: "allow" });

  // USER_CANCELED -> allow immediately
  const res3 = runStopHook(
    { cwd: workDir, terminationReason: "USER_CANCELED", continuationActive: false },
    { PLUGIN_DATA: dataDir }
  );
  assert.deepEqual(res3, { decision: "allow" });
});

test("Stop hook: emits Antigravity protojson decision='continue' on BLOCK and 'allow' on ALLOW", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-hook-gate-"));
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  const blockBin = path.join(root, "bin-block");
  const allowBin = path.join(root, "bin-allow");
  fs.mkdirSync(workDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const transcriptPath = path.join(root, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({ plannerResponse: { response: "Edited src/app.js to handle requests." } })}\n`,
    "utf8"
  );

  process.env.PLUGIN_DATA = dataDir;
  setConfig(workDir, "stopReviewGate", true);
  delete process.env.PLUGIN_DATA;

  // BLOCK scenario -> must return decision: "continue" with reason
  installFakeCodex(blockBin, "stop-block");
  const blockRes = runStopHook(
    {
      cwd: workDir,
      transcriptPath,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    },
    {
      PLUGIN_DATA: dataDir,
      PATH: `${blockBin}${path.delimiter}${process.env.PATH || ""}`
    }
  );
  assert.equal(blockRes.decision, "continue");
  assert.match(blockRes.reason, /Missing null check in src\/app\.js:5/);

  // ALLOW scenario -> must return decision: "allow"
  installFakeCodex(allowBin, "stop-allow");
  const allowRes = runStopHook(
    {
      cwd: workDir,
      transcriptPath,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false
    },
    {
      PLUGIN_DATA: dataDir,
      PATH: `${allowBin}${path.delimiter}${process.env.PATH || ""}`
    }
  );
  assert.deepEqual(allowRes, { decision: "allow" });
});
