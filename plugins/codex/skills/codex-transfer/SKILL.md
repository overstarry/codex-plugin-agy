---
name: codex-transfer
description: >-
  Transfer the current Antigravity / agy conversation (or a Claude Code session JSONL) into a persistent, resumable OpenAI Codex thread and return `codex resume <threadId>`. Use when the user wants to hand off this conversation to Codex CLI or Codex App.
---

# Codex Session Transfer

Hand off the current conversation into a persistent Codex thread using `codex_transfer`.

## Steps

1. Locate the current conversation's transcript path (e.g. `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`) if available, or use the user-provided `transcript_path`.
2. Draft a compact, factual `summary` covering:
   - Current goal and constraints
   - Key technical decisions and findings so far
   - Files already modified or under investigation
   - Immediate next step for Codex
3. Call `codex_transfer` with `{ cwd, transcript_path?, summary, model? }`.
4. Return the Codex session ID and the exact `codex resume <threadId>` command verbatim so the user can immediately continue in Codex CLI or App.
