---
name: codex-rescue
description: >-
  Delegate debugging, root-cause investigation, implementation, or follow-up coding work to OpenAI Codex via `codex_rescue`, with automatic resume-candidate detection and GPT-5.4 prompt tightening. Use when the user wants Codex to investigate, fix, implement, or continue a previous Codex task.
---

# Codex Rescue Delegation

Delegate substantial debugging, investigation, or implementation tasks to OpenAI Codex through the `codex-companion` MCP server.

## Workflow

1. **Check for a resumable thread** (unless the user explicitly said to resume or start fresh):
   - Call `codex_resume_candidate` with `{ cwd }`.
   - If `available: true`, use `ask_question` once to ask whether to `Continue current Codex thread` or `Start a new Codex thread` (put `(Recommended)` on the best match based on whether the request sounds like a follow-up).
2. **Tighten the prompt** (optional):
   - Follow the `gpt-5-4-prompting` skill to structure the prompt cleanly with XML tags (`<task>`, `<verification_loop>`, `<action_safety>`, etc.) without doing independent codebase investigation or solving the problem yourself.
3. **Invoke `codex_rescue`**:
   - Always pass `cwd`.
   - Set `write: true` by default unless the user explicitly requested read-only diagnosis/research.
   - Set `resume_last: true` when continuing the prior thread.
   - Pass `model` (mapping `spark` → `gpt-5.3-codex-spark`) and `effort` only when explicitly requested.
   - Pass `background: true` if requested or if the task is open-ended / long-running and the user wants async execution.

## Result Handling

- Return Codex's output verbatim, including touched files and the `codex resume <threadId>` command.
- If `codex_rescue` fails or Codex is not set up, report the error directly and recommend `codex_setup`. Do not silently substitute your own edits unless the user asks.
