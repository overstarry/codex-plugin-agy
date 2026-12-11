import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureAbsolutePath } from "./fs.mjs";

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
const MAX_TRANSCRIPT_CHARS = 32_000;
const MAX_MESSAGE_CHARS = 2_000;

function resolveUserPath(cwd, value) {
  if (!value) {
    return "";
  }
  const str = String(value).trim();
  if (str === "~") {
    return os.homedir();
  }
  if (str.startsWith("~/") || str.startsWith("~\\")) {
    return path.join(os.homedir(), str.slice(2));
  }
  return ensureAbsolutePath(cwd, str);
}

export function isClaudeProjectTranscript(cwd, sourcePath) {
  if (!sourcePath) {
    return false;
  }
  const resolved = resolveUserPath(cwd, sourcePath);
  if (path.extname(resolved) !== ".jsonl") {
    return false;
  }
  try {
    const realSource = fs.realpathSync(resolved);
    const realProjects = fs.realpathSync(CLAUDE_PROJECTS_DIR);
    const relative = path.relative(realProjects, realSource);
    return Boolean(relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

function flattenContent(value) {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") {
          return item;
        }
        if (item && typeof item === "object") {
          if (typeof item.text === "string") {
            return item.text;
          }
          if (typeof item.content === "string") {
            return item.content;
          }
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string") {
      return value.text.trim();
    }
    if (typeof value.content === "string") {
      return value.content.trim();
    }
    if (typeof value.response === "string") {
      return value.response.trim();
    }
    if (typeof value.userInput === "string") {
      return value.userInput.trim();
    }
  }
  return "";
}

function extractEntryFromJsonlRecord(record) {
  if (!record || typeof record !== "object") {
    return null;
  }

  // Standard chat-style { role, content }
  if (typeof record.role === "string") {
    const role = record.role.toLowerCase();
    const text = flattenContent(record.content ?? record.message ?? record.text);
    if (text && (role === "user" || role === "assistant" || role === "model")) {
      return { role: role === "user" ? "user" : "assistant", text };
    }
  }

  // Antigravity trajectory-style step records
  if (record.userInput) {
    const text = flattenContent(record.userInput.items ?? record.userInput.userResponse ?? record.userInput);
    if (text) {
      return { role: "user", text };
    }
  }

  if (record.plannerResponse) {
    const text = flattenContent(record.plannerResponse.modifiedResponse ?? record.plannerResponse.response);
    if (text) {
      return { role: "assistant", text };
    }
  }

  if (typeof record.type === "string") {
    const type = record.type.toLowerCase();
    const text = flattenContent(record.text ?? record.content ?? record.message ?? record.payload);
    if (text && (type.includes("user") || type.includes("human"))) {
      return { role: "user", text };
    }
    if (text && (type.includes("assistant") || type.includes("model") || type.includes("planner"))) {
      return { role: "assistant", text };
    }
  }

  return null;
}

function truncateText(text, limit) {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit - 16)}\n...[truncated]`;
}

export function extractTranscriptMessages(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }

  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const messages = [];

  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = extractEntryFromJsonlRecord(parsed);
    if (entry) {
      messages.push(entry);
    }
  }

  return messages;
}

export function extractLastAssistantMessage(transcriptPath) {
  const messages = extractTranscriptMessages(transcriptPath);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "assistant" && messages[index].text.trim()) {
      return messages[index].text.trim();
    }
  }
  return "";
}

export function buildTransferHandoffPrompt({ cwd, transcriptPath = null, summary = "" }) {
  const parts = [
    "<task>",
    "Absorb the transferred Antigravity conversation context below so the user can seamlessly continue working with you via `codex resume`.",
    "Do NOT edit files or run mutating commands during this handoff turn.",
    "Respond concisely confirming the current objective, key context/decisions you absorbed, and the suggested immediate next step.",
    "</task>",
    "",
    `<workspace>${cwd}</workspace>`
  ];

  if (summary && summary.trim()) {
    parts.push("", "<handoff_summary>", summary.trim(), "</handoff_summary>");
  }

  if (transcriptPath) {
    const resolved = resolveUserPath(cwd, transcriptPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Transcript file not found: ${resolved}`);
    }
    const messages = extractTranscriptMessages(resolved);
    if (messages.length > 0) {
      const selected = [];
      let totalChars = 0;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const formatted = `[${messages[i].role.toUpperCase()}]\n${truncateText(messages[i].text, MAX_MESSAGE_CHARS)}`;
        if (totalChars + formatted.length > MAX_TRANSCRIPT_CHARS && selected.length > 0) {
          break;
        }
        selected.unshift(formatted);
        totalChars += formatted.length;
      }
      parts.push("", "<transferred_conversation>", selected.join("\n\n---\n\n"), "</transferred_conversation>");
    }
  }

  return parts.join("\n");
}

export function resolveTransferPath(cwd, requestedPath) {
  return resolveUserPath(cwd, requestedPath);
}
