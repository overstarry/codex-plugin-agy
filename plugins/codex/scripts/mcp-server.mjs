#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import readline from "node:readline";

import { CompanionService } from "./lib/companion-service.mjs";

const MANIFEST_URL = new URL("../plugin.json", import.meta.url);
let serverVersion = "1.0.0";
try {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_URL, "utf8"));
  if (typeof manifest?.version === "string" && manifest.version.trim()) {
    serverVersion = manifest.version.trim();
  }
} catch {
  // Keep fallback version.
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const TOOLS = [
  {
    name: "codex_setup",
    description:
      "Check whether local Codex CLI and authentication are ready, and optionally enable or disable the stop-time Codex review gate for a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository directory."
        },
        enable_review_gate: {
          type: "boolean",
          description: "Enable the Stop-hook Codex review gate for this workspace."
        },
        disable_review_gate: {
          type: "boolean",
          description: "Disable the Stop-hook Codex review gate for this workspace."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "codex_review",
    description:
      "Run a standard read-only Codex code review (built-in reviewer) against local uncommitted changes or a branch diff. Never edits files. Foreground runs automatically move to background after 120s to avoid MCP timeouts.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository directory."
        },
        base: {
          type: "string",
          description: "Optional base branch/ref for branch diff review (e.g. 'main')."
        },
        scope: {
          type: "string",
          enum: ["auto", "working-tree", "branch"],
          description: "Target scope. Defaults to 'auto' (working-tree if dirty, else branch against default branch)."
        },
        model: {
          type: "string",
          description: "Optional Codex model override."
        },
        background: {
          type: "boolean",
          description: "Run asynchronously in the background and return a job ID immediately."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "codex_adversarial_review",
    description:
      "Run a steerable, read-only adversarial Codex review that challenges design choices, assumptions, edge cases, and failure modes with structured JSON findings. Foreground runs automatically move to background after 120s to avoid MCP timeouts.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository directory."
        },
        focus: {
          type: "string",
          description: "Optional focus area or design question to pressure-test (e.g. 'check auth boundaries and race conditions')."
        },
        base: {
          type: "string",
          description: "Optional base branch/ref for branch diff review."
        },
        scope: {
          type: "string",
          enum: ["auto", "working-tree", "branch"],
          description: "Target scope. Defaults to 'auto'."
        },
        model: {
          type: "string",
          description: "Optional Codex model override."
        },
        background: {
          type: "boolean",
          description: "Run asynchronously in the background and return a job ID immediately."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "codex_rescue",
    description:
      "Delegate debugging, root-cause investigation, implementation, or follow-up work to a persistent Codex thread (resumable via `codex resume <threadId>`). Foreground runs automatically move to background after 120s to avoid MCP timeouts.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        },
        prompt: {
          type: "string",
          description: "Concrete task instruction for Codex. Optional when `resume_last` is true."
        },
        write: {
          type: "boolean",
          description: "Allow Codex to edit files in workspace-write sandbox (default: true). Set false for read-only diagnosis."
        },
        resume_last: {
          type: "boolean",
          description: "Continue the latest resumable Codex task thread for this workspace instead of starting a new thread."
        },
        model: {
          type: "string",
          description: "Optional model name. 'spark' maps to 'gpt-5.3-codex-spark'."
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort level."
        },
        background: {
          type: "boolean",
          description: "Run asynchronously in the background and return a job ID immediately."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "codex_resume_candidate",
    description:
      "Check whether a previous finished Codex rescue thread exists in the current session so the user can choose between continuing or starting fresh.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "codex_job_status",
    description:
      "Inspect active and recent Codex jobs for a workspace, or check a specific job ID (optionally waiting until it completes).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        },
        job_id: {
          type: "string",
          description: "Optional job ID (or unique prefix) to inspect in detail."
        },
        all: {
          type: "boolean",
          description: "Show all stored jobs for this session instead of capping at 8."
        },
        wait: {
          type: "boolean",
          description: "Wait for `job_id` to finish before returning (requires `job_id`)."
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          maximum: 120000,
          description:
            "Maximum time to wait in milliseconds when `wait` is true (default: 60000, max: 120000 to stay safely below the 3m MCP tool timeout)."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "codex_job_result",
    description:
      "Retrieve the full stored output and `codex resume <threadId>` command for a finished Codex job.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        },
        job_id: {
          type: "string",
          description: "Optional job ID (or unique prefix). Defaults to the latest finished job in this session."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "codex_job_cancel",
    description:
      "Interrupt and cancel an active background Codex job in a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        },
        job_id: {
          type: "string",
          description: "Optional active job ID. If omitted, cancels the single active job in this session."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: "codex_transfer",
    description:
      "Transfer the current Antigravity session (via transcript_path and/or handoff summary) into a persistent Codex thread and return `codex resume <threadId>`.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory."
        },
        transcript_path: {
          type: "string",
          description: "Path to Antigravity transcript.jsonl (or a Claude ~/.claude/projects/*.jsonl file)."
        },
        summary: {
          type: "string",
          description: "Optional structured handoff summary of goals, decisions, modified files, and next steps."
        },
        model: {
          type: "string",
          description: "Optional Codex model override."
        }
      },
      required: ["cwd"],
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  }
];

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeMessage({ jsonrpc: "2.0", id, error });
}

function formatToolResponse(outcome) {
  return {
    content: [
      {
        type: "text",
        text: outcome.rendered
      }
    ],
    structuredContent: outcome.payload,
    isError: Boolean(outcome.isError)
  };
}

async function dispatchToolCall(service, name, args) {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  switch (name) {
    case "codex_setup":
      return formatToolResponse(await service.setup(safeArgs));
    case "codex_review":
      return formatToolResponse(await service.review(safeArgs));
    case "codex_adversarial_review":
      return formatToolResponse(await service.adversarialReview(safeArgs));
    case "codex_rescue":
      return formatToolResponse(await service.rescue(safeArgs));
    case "codex_resume_candidate":
      return formatToolResponse(service.resumeCandidate(safeArgs));
    case "codex_job_status":
      return formatToolResponse(await service.jobStatus(safeArgs));
    case "codex_job_result":
      return formatToolResponse(service.jobResult(safeArgs));
    case "codex_job_cancel":
      return formatToolResponse(await service.jobCancel(safeArgs));
    case "codex_transfer":
      return formatToolResponse(await service.transfer(safeArgs));
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }
}

export function startMcpServer() {
  const service = new CompanionService();
  let shuttingDown = false;

  async function gracefulExit(code = 0) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await service.shutdown();
    } catch (error) {
      process.stderr.write(`[codex-mcp] shutdown error: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    process.exit(code);
  }

  async function handleRequest(message) {
    const { id, method, params } = message;

    // Notifications (no id) require no response.
    if (id === undefined || id === null) {
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion = params?.protocolVersion;
          const protocolVersion =
            typeof requestedVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
              ? requestedVersion
              : DEFAULT_PROTOCOL_VERSION;
          sendResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: {
              name: "codex-companion",
              version: serverVersion
            }
          });
          return;
        }
        case "ping":
          sendResult(id, {});
          return;
        case "tools/list":
          sendResult(id, { tools: TOOLS });
          return;
        case "tools/call": {
          const toolName = params?.name;
          if (typeof toolName !== "string" || !toolName) {
            sendError(id, -32602, "Missing tool name in tools/call.");
            return;
          }
          try {
            const result = await dispatchToolCall(service, toolName, params?.arguments);
            sendResult(id, result);
          } catch (error) {
            if (error?.rpcCode === -32602) {
              sendError(id, -32602, error.message);
              return;
            }
            const text = error instanceof Error ? error.message : String(error);
            sendResult(id, {
              content: [{ type: "text", text }],
              isError: true
            });
          }
          return;
        }
        case "resources/list":
          sendResult(id, { resources: [] });
          return;
        case "prompts/list":
          sendResult(id, { prompts: [] });
          return;
        default:
          sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      sendError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      sendError(null, -32700, `Parse error: ${error.message}`);
      return;
    }
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        void handleRequest(entry);
      }
      return;
    }
    void handleRequest(parsed);
  });

  rl.on("close", () => {
    void gracefulExit(0);
  });

  process.on("SIGINT", () => {
    void gracefulExit(0);
  });

  process.on("SIGTERM", () => {
    void gracefulExit(0);
  });
}

startMcpServer();
