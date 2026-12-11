import crypto from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildPersistentTaskThreadName,
  closeAppServerPool,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./codex.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./job-control.mjs";
import { binaryAvailable, terminateProcessTree } from "./process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult
} from "./render.mjs";
import { generateJobId, getConfig, listJobs, setConfig, upsertJob, writeJobFile } from "./state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./tracked-jobs.mjs";
import {
  buildTransferHandoffPrompt,
  isClaudeProjectTranscript,
  resolveTransferPath
} from "./transfer.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 60_000;
const MAX_STATUS_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 1_000;
const DEFAULT_FOREGROUND_SOFT_TIMEOUT_MS = 120_000;
const MAX_FOREGROUND_SOFT_TIMEOUT_MS = 150_000;
const FOREGROUND_TIMEOUT_SENTINEL = Symbol("foreground-timeout");

function resolveForegroundSoftTimeoutMs(requestedMs = null) {
  const envOverride = Number(process.env.CODEX_AGY_FOREGROUND_TIMEOUT_MS);
  if (Number.isFinite(envOverride) && envOverride >= 100) {
    return Math.min(Math.floor(envOverride), MAX_FOREGROUND_SOFT_TIMEOUT_MS);
  }
  const parsed = Number(requestedMs);
  if (Number.isFinite(parsed) && parsed >= 100) {
    return Math.min(Math.floor(parsed), MAX_FOREGROUND_SOFT_TIMEOUT_MS);
  }
  return DEFAULT_FOREGROUND_SOFT_TIMEOUT_MS;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

export function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

export function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh.`
    );
  }
  return normalized;
}

function resolveCwd(cwd) {
  if (typeof cwd === "string" && cwd.trim()) {
    return path.resolve(cwd.trim());
  }
  return process.cwd();
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing app-server support. Install it with `npm install -g @openai/codex`, then run `codex_setup`."
    );
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }
  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }
  return null;
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

export class CompanionService {
  constructor(options = {}) {
    this.sessionId =
      options.sessionId ??
      process.env[SESSION_ID_ENV] ??
      `agy-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    this.env = {
      ...process.env,
      [SESSION_ID_ENV]: this.sessionId
    };
    /** @type {Map<string, { workspaceRoot: string, controller: AbortController, client: any, threadId: string | null, turnId: string | null, promise: Promise<unknown> | null }>} */
    this.activeRuns = new Map();
  }

  filterSessionJobs(jobs) {
    return jobs.filter((job) => job.sessionId === this.sessionId);
  }

  createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
    const kindLabel = kind === "adversarial-review" ? "adversarial-review" : jobClass === "review" ? "review" : "rescue";
    return createJobRecord(
      {
        id: generateJobId(prefix),
        kind,
        kindLabel,
        title,
        workspaceRoot,
        jobClass,
        summary,
        write
      },
      { env: this.env }
    );
  }

  createTrackedProgress(job) {
    const logFile = createJobLogFile(job.workspaceRoot, job.id, job.title);
    return {
      logFile,
      progress: createProgressReporter({
        stderr: false,
        logFile,
        onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
      })
    };
  }

  async resolveLatestTrackedTaskThread(cwd, options = {}) {
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
    const visibleJobs = this.filterSessionJobs(jobs);
    const activeTask = visibleJobs.find((job) => job.jobClass === "task" && isActiveJobStatus(job.status));
    if (activeTask) {
      throw new Error(`Task ${activeTask.id} is still running. Call codex_job_status before continuing it.`);
    }

    const trackedTask = findLatestResumableTaskJob(visibleJobs);
    if (trackedTask) {
      return { id: trackedTask.threadId };
    }

    return findLatestTaskThread(workspaceRoot);
  }

  async setup(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);

    if (args.enable_review_gate && args.disable_review_gate) {
      throw new Error("Choose either enable_review_gate or disable_review_gate, not both.");
    }

    const actionsTaken = [];
    if (args.enable_review_gate) {
      setConfig(workspaceRoot, "stopReviewGate", true);
      actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
    } else if (args.disable_review_gate) {
      setConfig(workspaceRoot, "stopReviewGate", false);
      actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
    }

    const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
    const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
    const codexStatus = getCodexAvailability(cwd);
    const authStatus = await getCodexAuthStatus(cwd);
    const config = getConfig(workspaceRoot);

    const nextSteps = [];
    if (!codexStatus.available) {
      nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
    }
    if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
      nextSteps.push("Run `codex login` in a terminal.");
      nextSteps.push("If browser login is blocked, retry with `codex login --device-auth` or `codex login --with-api-key`.");
    }
    if (!config.stopReviewGate) {
      nextSteps.push("Optional: call `codex_setup` with `enable_review_gate: true` to require a stop-time Codex review.");
    }

    const payload = {
      ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
      workspaceRoot,
      node: nodeStatus,
      npm: npmStatus,
      codex: codexStatus,
      auth: authStatus,
      sessionRuntime: getSessionRuntimeStatus(this.env, workspaceRoot),
      reviewGateEnabled: Boolean(config.stopReviewGate),
      actionsTaken,
      nextSteps
    };

    return {
      payload,
      rendered: renderSetupReport(payload)
    };
  }

  async executeTrackedOperation(job, runner, { background = false } = {}) {
    const { logFile, progress } = this.createTrackedProgress(job);
    const controller = new AbortController();
    const runHandle = {
      workspaceRoot: job.workspaceRoot,
      controller,
      client: null,
      threadId: null,
      turnId: null,
      promise: null
    };
    this.activeRuns.set(job.id, runHandle);

    const onTurnStarted = ({ client, threadId, turnId }) => {
      runHandle.client = client;
      runHandle.threadId = threadId;
      runHandle.turnId = turnId;
    };

    const runPromise = runTrackedJob(
      job,
      () => runner({ progress, signal: controller.signal, onTurnStarted }),
      { logFile, signal: controller.signal }
    ).finally(() => {
      this.activeRuns.delete(job.id);
    });
    runHandle.promise = runPromise;

    if (background) {
      // Prevent unhandled rejection if a background job fails after returning launch acknowledgement.
      runPromise.catch(() => {});
      const payload = {
        jobId: job.id,
        status: "running",
        title: job.title,
        summary: job.summary,
        logFile
      };
      return {
        payload,
        rendered: `${job.title} started in the background as ${job.id}. Call codex_job_status (job_id: "${job.id}", wait: true, timeout_ms: 60000) to wait or codex_job_result once finished.\n`,
        isError: false
      };
    }

    const softTimeoutMs = resolveForegroundSoftTimeoutMs();
    let timer = null;
    const raceOutcome = await Promise.race([
      runPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(FOREGROUND_TIMEOUT_SENTINEL), softTimeoutMs);
        timer.unref?.();
      })
    ]);
    if (timer) {
      clearTimeout(timer);
    }

    if (raceOutcome === FOREGROUND_TIMEOUT_SENTINEL) {
      // Keep the job running in the background instead of hitting the 3m MCP client deadline.
      runPromise.catch(() => {});
      const snapshot = buildSingleJobSnapshot(job.workspaceRoot, job.id);
      const seconds = Math.max(1, Math.round(softTimeoutMs / 1000));
      const payload = {
        jobId: job.id,
        status: snapshot.job.status,
        phase: snapshot.job.phase,
        promotedToBackground: true,
        title: job.title,
        summary: job.summary,
        logFile,
        progressPreview: snapshot.job.progressPreview
      };
      const rendered = [
        `${job.title} is still running after ${seconds}s and has been moved to the background as ${job.id} to avoid the 3m MCP tool timeout.`,
        "",
        renderJobStatusReport(snapshot.job).trimEnd(),
        "",
        `Next: call codex_job_status (job_id: "${job.id}", wait: true, timeout_ms: 60000) to keep waiting, or codex_job_result once finished.`,
        ""
      ].join("\n");
      return {
        payload,
        rendered,
        isError: false
      };
    }

    const execution = raceOutcome;
    return {
      payload: {
        jobId: job.id,
        ...execution.payload
      },
      rendered: execution.rendered,
      isError: execution.exitStatus !== 0
    };
  }

  async review(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    ensureCodexAvailable(cwd);
    ensureGitRepository(cwd);

    const target = resolveReviewTarget(cwd, {
      base: args.base ?? null,
      scope: args.scope ?? "auto"
    });
    const reviewTarget = buildNativeReviewTarget(target);
    if (!reviewTarget) {
      throw new Error("Unsupported review target for native Codex review. Use codex_adversarial_review instead.");
    }

    const model = normalizeRequestedModel(args.model);
    const job = this.createCompanionJob({
      prefix: "review",
      kind: "review",
      title: "Codex Review",
      workspaceRoot,
      jobClass: "review",
      summary: `Review ${target.label}`
    });

    return this.executeTrackedOperation(
      job,
      async ({ progress, signal, onTurnStarted }) => {
        const result = await runAppServerReview(cwd, {
          target: reviewTarget,
          model,
          onProgress: progress,
          onTurnStarted,
          signal
        });
        const payload = {
          review: "Review",
          target,
          threadId: result.threadId,
          sourceThreadId: result.sourceThreadId,
          codex: {
            status: result.status,
            stderr: result.stderr,
            stdout: result.reviewText,
            reasoning: result.reasoningSummary
          }
        };
        const rendered = renderNativeReviewResult(
          {
            status: result.status,
            stdout: result.reviewText,
            stderr: result.stderr
          },
          { reviewLabel: "Review", targetLabel: target.label, reasoningSummary: result.reasoningSummary }
        );
        return {
          exitStatus: result.status,
          threadId: result.threadId,
          turnId: result.turnId,
          payload,
          rendered,
          summary: firstMeaningfulLine(result.reviewText, "Review completed.")
        };
      },
      { background: Boolean(args.background) }
    );
  }

  async adversarialReview(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    ensureCodexAvailable(cwd);
    ensureGitRepository(cwd);

    const target = resolveReviewTarget(cwd, {
      base: args.base ?? null,
      scope: args.scope ?? "auto"
    });
    const focusText = typeof args.focus === "string" ? args.focus.trim() : "";
    const model = normalizeRequestedModel(args.model);
    const job = this.createCompanionJob({
      prefix: "review",
      kind: "adversarial-review",
      title: "Codex Adversarial Review",
      workspaceRoot,
      jobClass: "review",
      summary: `Adversarial Review ${target.label}`
    });

    return this.executeTrackedOperation(
      job,
      async ({ progress, signal, onTurnStarted }) => {
        const context = collectReviewContext(cwd, target);
        const prompt = buildAdversarialReviewPrompt(context, focusText);
        const result = await runAppServerTurn(context.repoRoot, {
          prompt,
          model,
          sandbox: "read-only",
          outputSchema: readOutputSchema(REVIEW_SCHEMA),
          onProgress: progress,
          onTurnStarted,
          signal
        });
        const parsed = parseStructuredOutput(result.finalMessage, {
          status: result.status,
          failureMessage: result.error?.message ?? result.stderr
        });
        const payload = {
          review: "Adversarial Review",
          target,
          threadId: result.threadId,
          context: {
            repoRoot: context.repoRoot,
            branch: context.branch,
            summary: context.summary,
            inputMode: context.inputMode
          },
          codex: {
            status: result.status,
            stderr: result.stderr,
            stdout: result.finalMessage,
            reasoning: result.reasoningSummary
          },
          result: parsed.parsed,
          rawOutput: parsed.rawOutput,
          parseError: parsed.parseError,
          reasoningSummary: result.reasoningSummary
        };
        const rendered = renderReviewResult(parsed, {
          reviewLabel: "Adversarial Review",
          targetLabel: context.target.label,
          reasoningSummary: result.reasoningSummary
        });
        return {
          exitStatus: result.status,
          threadId: result.threadId,
          turnId: result.turnId,
          payload,
          rendered,
          summary:
            parsed.parsed?.summary ??
            parsed.parseError ??
            firstMeaningfulLine(result.finalMessage, "Adversarial Review finished.")
        };
      },
      { background: Boolean(args.background) }
    );
  }

  async rescue(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    ensureCodexAvailable(cwd);

    const model = normalizeRequestedModel(args.model);
    const effort = normalizeReasoningEffort(args.effort);
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    const resumeLast = Boolean(args.resume_last);
    const write = args.write !== false;

    if (!prompt && !resumeLast) {
      throw new Error("Provide a `prompt` or set `resume_last: true`.");
    }

    const title = resumeLast ? "Codex Resume" : "Codex Task";
    const summary = shorten(prompt || (resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task"));
    const job = this.createCompanionJob({
      prefix: "task",
      kind: "task",
      title,
      workspaceRoot,
      jobClass: "task",
      summary,
      write
    });

    return this.executeTrackedOperation(
      job,
      async ({ progress, signal, onTurnStarted }) => {
        let resumeThreadId = null;
        if (resumeLast) {
          const latestThread = await this.resolveLatestTrackedTaskThread(workspaceRoot, {
            excludeJobId: job.id
          });
          if (!latestThread) {
            throw new Error("No previous Codex task thread was found for this repository.");
          }
          resumeThreadId = latestThread.id;
        }

        const result = await runAppServerTurn(workspaceRoot, {
          resumeThreadId,
          prompt,
          defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
          model,
          effort,
          sandbox: write ? "workspace-write" : "read-only",
          onProgress: progress,
          onTurnStarted,
          signal,
          persistThread: true,
          threadName: resumeThreadId ? null : buildPersistentTaskThreadName(prompt || DEFAULT_CONTINUE_PROMPT)
        });

        const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
        const failureMessage = result.error?.message ?? result.stderr ?? "";
        const renderedBase = renderTaskResult(
          {
            rawOutput,
            failureMessage,
            reasoningSummary: result.reasoningSummary
          },
          { title, jobId: job.id, write }
        );
        const rendered = result.threadId
          ? `${renderedBase}\nCodex session ID: ${result.threadId}\nResume in Codex: codex resume ${result.threadId}\n`
          : renderedBase;

        const payload = {
          status: result.status,
          threadId: result.threadId,
          rawOutput,
          touchedFiles: result.touchedFiles,
          reasoningSummary: result.reasoningSummary,
          resumeCommand: result.threadId ? `codex resume ${result.threadId}` : null
        };

        return {
          exitStatus: result.status,
          threadId: result.threadId,
          turnId: result.turnId,
          payload,
          rendered,
          summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${title} finished.`))
        };
      },
      { background: Boolean(args.background) }
    );
  }

  resumeCandidate(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const jobs = this.filterSessionJobs(sortJobsNewestFirst(listJobs(workspaceRoot)));
    const candidate = findLatestResumableTaskJob(jobs);

    const payload = {
      available: Boolean(candidate),
      sessionId: this.sessionId,
      candidate:
        candidate == null
          ? null
          : {
              id: candidate.id,
              status: candidate.status,
              title: candidate.title ?? null,
              summary: candidate.summary ?? null,
              threadId: candidate.threadId,
              completedAt: candidate.completedAt ?? null,
              updatedAt: candidate.updatedAt ?? null
            }
    };

    const rendered = candidate
      ? `Resumable task found: ${candidate.id} (${candidate.status}, thread ${candidate.threadId}).\nSummary: ${candidate.summary ?? "(none)"}\n`
      : "No resumable Codex task thread found for this session.\n";

    return { payload, rendered };
  }

  async jobStatus(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const reference = typeof args.job_id === "string" ? args.job_id.trim() : "";

    if (reference) {
      let snapshot = buildSingleJobSnapshot(cwd, reference);
      let clamped = false;
      let requestedTimeout = null;
      if (args.wait && isActiveJobStatus(snapshot.job.status)) {
        requestedTimeout = Number(args.timeout_ms);
        const rawTimeout =
          Number.isFinite(requestedTimeout) && requestedTimeout > 0
            ? Math.floor(requestedTimeout)
            : DEFAULT_STATUS_WAIT_TIMEOUT_MS;
        clamped = rawTimeout > MAX_STATUS_WAIT_TIMEOUT_MS;
        const timeoutMs = Math.min(rawTimeout, MAX_STATUS_WAIT_TIMEOUT_MS);
        const deadline = Date.now() + timeoutMs;
        const activePromise = this.activeRuns.get(snapshot.job.id)?.promise?.catch(() => {}) ?? null;

        while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
          const remaining = Math.max(0, deadline - Date.now());
          const stepMs = Math.min(DEFAULT_STATUS_POLL_INTERVAL_MS, remaining);
          if (activePromise) {
            await Promise.race([activePromise, sleep(stepMs)]);
          } else {
            await sleep(stepMs);
          }
          snapshot = buildSingleJobSnapshot(cwd, reference);
        }
        snapshot = {
          ...snapshot,
          waitTimedOut: isActiveJobStatus(snapshot.job.status),
          timeoutMs,
          timeoutClamped: clamped
        };
      }
      let rendered = renderJobStatusReport(snapshot.job);
      if (snapshot.waitTimedOut) {
        const waitedSec = Math.max(1, Math.round(snapshot.timeoutMs / 1000));
        const clampNote = clamped
          ? ` (clamped from ${Math.floor(requestedTimeout)}ms to stay safely below the 3m MCP tool timeout)`
          : "";
        rendered += `\nNote: Job is still ${snapshot.job.status} after waiting ${waitedSec}s${clampNote}. Call codex_job_status again with wait: true (recommended timeout_ms: 60000) to keep waiting, or check again later.\n`;
      }
      return {
        payload: snapshot,
        rendered
      };
    }

    if (args.wait) {
      throw new Error("`wait: true` requires a `job_id`.");
    }

    const report = buildStatusSnapshot(cwd, {
      all: Boolean(args.all),
      env: this.env
    });
    return {
      payload: report,
      rendered: renderStatusReport(report)
    };
  }

  jobResult(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const reference = typeof args.job_id === "string" ? args.job_id.trim() : "";
    const { workspaceRoot, job } = resolveResultJob(cwd, reference);
    const storedJob = readStoredJob(workspaceRoot, job.id);
    return {
      payload: { job, storedJob },
      rendered: renderStoredJobResult(job, storedJob)
    };
  }

  async jobCancel(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const reference = typeof args.job_id === "string" ? args.job_id.trim() : "";
    const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: this.env });
    const existing = readStoredJob(workspaceRoot, job.id) ?? {};
    const activeRun = this.activeRuns.get(job.id) ?? null;
    const threadId = activeRun?.threadId ?? existing.threadId ?? job.threadId ?? null;
    const turnId = activeRun?.turnId ?? existing.turnId ?? job.turnId ?? null;

    const interrupt = await interruptAppServerTurn(cwd, {
      threadId,
      turnId,
      client: activeRun?.client ?? null
    });

    if (interrupt.attempted) {
      appendLogLine(
        job.logFile,
        interrupt.interrupted
          ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
          : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
      );
    }

    if (activeRun) {
      activeRun.controller.abort();
      if (activeRun.client && !interrupt.interrupted) {
        await activeRun.client.close().catch(() => {});
      }
    } else if (Number.isFinite(job.pid) && job.pid !== process.pid) {
      try {
        terminateProcessTree(job.pid);
      } catch {
        // Ignore missing or already exited process.
      }
    }

    appendLogLine(job.logFile, "Cancelled by user.");

    const completedAt = nowIso();
    const nextJob = {
      ...job,
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      completedAt,
      errorMessage: "Cancelled by user."
    };

    writeJobFile(workspaceRoot, job.id, {
      ...existing,
      ...nextJob,
      cancelledAt: completedAt
    });
    upsertJob(workspaceRoot, {
      id: job.id,
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      errorMessage: "Cancelled by user.",
      completedAt
    });

    const payload = {
      jobId: job.id,
      status: "cancelled",
      title: job.title,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted
    };

    return {
      payload,
      rendered: renderCancelReport(nextJob)
    };
  }

  async transfer(args = {}) {
    const cwd = resolveCwd(args.cwd);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    ensureCodexAvailable(cwd);

    const transcriptPath = typeof args.transcript_path === "string" ? args.transcript_path.trim() : "";
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    const model = normalizeRequestedModel(args.model);

    // Bonus path: if caller explicitly points to a Claude Code transcript under ~/.claude/projects,
    // use Codex's native externalAgentConfig/import RPC directly.
    if (transcriptPath && isClaudeProjectTranscript(cwd, transcriptPath)) {
      const resolvedSource = resolveTransferPath(cwd, transcriptPath);
      const imported = await importExternalAgentSession(workspaceRoot, { sourcePath: resolvedSource });
      const payload = {
        mode: "native-claude-import",
        threadId: imported.threadId,
        resumeCommand: `codex resume ${imported.threadId}`,
        sourcePath: resolvedSource
      };
      const rendered = [
        "Transferred the Claude session into a Codex thread with visible turn history.",
        `Codex session ID: ${payload.threadId}`,
        `Resume in Codex: ${payload.resumeCommand}`,
        ""
      ].join("\n");
      return { payload, rendered };
    }

    if (!transcriptPath && !summary) {
      throw new Error("Provide `transcript_path` (path to Antigravity transcript.jsonl) and/or a `summary` to transfer.");
    }

    const prompt = buildTransferHandoffPrompt({
      cwd: workspaceRoot,
      transcriptPath: transcriptPath || null,
      summary
    });

    const result = await runAppServerTurn(workspaceRoot, {
      prompt,
      model,
      sandbox: "read-only",
      persistThread: true,
      threadName: buildPersistentTaskThreadName(summary || path.basename(transcriptPath || workspaceRoot), "Antigravity Transfer")
    });

    if (result.status !== 0 || !result.threadId) {
      throw new Error(result.error?.message ?? result.stderr ?? "Failed to create a transferred Codex thread.");
    }

    const payload = {
      mode: "handoff-thread",
      threadId: result.threadId,
      resumeCommand: `codex resume ${result.threadId}`,
      sourcePath: transcriptPath ? resolveTransferPath(cwd, transcriptPath) : null,
      acknowledgement: result.finalMessage
    };

    const lines = [
      "Transferred the Antigravity session context into a persistent Codex thread.",
      `Codex session ID: ${payload.threadId}`,
      `Resume in Codex: ${payload.resumeCommand}`
    ];
    if (result.finalMessage?.trim()) {
      lines.push("", "Codex handoff acknowledgement:", result.finalMessage.trim());
    }

    return {
      payload,
      rendered: `${lines.join("\n")}\n`
    };
  }

  async shutdown() {
    for (const [jobId, run] of this.activeRuns.entries()) {
      try {
        if (run.threadId && run.turnId && run.client?.isAlive()) {
          await interruptAppServerTurn(run.workspaceRoot, {
            threadId: run.threadId,
            turnId: run.turnId,
            client: run.client
          });
        }
      } catch {
        // Best-effort interrupt during shutdown.
      }
      run.controller.abort();
      const completedAt = nowIso();
      try {
        upsertJob(run.workspaceRoot, {
          id: jobId,
          status: "cancelled",
          phase: "cancelled",
          pid: null,
          errorMessage: "Cancelled because the MCP session ended.",
          completedAt
        });
      } catch {
        // Ignore state write failures during shutdown.
      }
    }
    this.activeRuns.clear();
    await closeAppServerPool();
  }
}
