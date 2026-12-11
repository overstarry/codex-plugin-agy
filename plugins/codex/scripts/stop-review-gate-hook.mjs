#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability, runAppServerTurn } from "./lib/codex.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { extractLastAssistantMessage } from "./lib/transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function emitDecision(decision, reason = null) {
  const payload = reason ? { decision, reason } : { decision };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function resolveHookCwd(input) {
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0].trim()) {
    return input.workspacePaths[0].trim();
  }
  return process.cwd();
}

export function buildStopReviewPrompt(lastAssistantMessage = "") {
  const trimmed = String(lastAssistantMessage ?? "").trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const agentResponseBlock = trimmed ? ["Previous agent response:", trimmed].join("\n") : "";
  return interpolateTemplate(template, {
    AGENT_RESPONSE_BLOCK: agentResponseBlock
  });
}

export function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review returned no final output. Run `codex_review` manually or disable the review gate via `codex_setup`."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before stopping: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review returned an unexpected format. Run `codex_review` manually or disable the review gate via `codex_setup`."
  };
}

async function runStopReview(workspaceRoot, input) {
  const lastAssistantMessage =
    (typeof input.lastAssistantMessage === "string" && input.lastAssistantMessage.trim()) ||
    extractLastAssistantMessage(input.transcriptPath);
  const prompt = buildStopReviewPrompt(lastAssistantMessage);

  try {
    const result = await runAppServerTurn(workspaceRoot, {
      prompt,
      sandbox: "read-only",
      persistThread: true,
      threadName: "Codex Stop Gate Review",
      pooled: false
    });

    if (result.status !== 0) {
      const detail = String(result.error?.message ?? result.stderr ?? "").trim();
      return {
        ok: false,
        reason: detail
          ? `The stop-time Codex review failed: ${detail}`
          : "The stop-time Codex review failed. Run `codex_review` manually."
      };
    }

    return parseStopReviewOutput(result.finalMessage);
  } catch (error) {
    return {
      ok: false,
      reason: `The stop-time Codex review failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function main() {
  const input = readHookInput();
  const cwd = resolveHookCwd(input);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);

  // Only inspect normal turn completions; never trap canceled, errored, or already-continued turns in a loop.
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    emitDecision("allow");
    return;
  }

  if (input.continuationActive === true) {
    emitDecision("allow");
    return;
  }

  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Use codex_job_status or codex_job_cancel if needed.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningTaskNote);
    emitDecision("allow");
    return;
  }

  const availability = getCodexAvailability(workspaceRoot);
  if (!availability.available) {
    logNote(`Codex is not available for the review gate (${availability.detail}). Call codex_setup.`);
    logNote(runningTaskNote);
    emitDecision("allow");
    return;
  }

  const review = await runStopReview(workspaceRoot, input);
  if (!review.ok) {
    const reason = runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason;
    emitDecision("continue", reason);
    return;
  }

  logNote(runningTaskNote);
  emitDecision("allow");
}

const isMainEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    emitDecision("allow");
  });
}
