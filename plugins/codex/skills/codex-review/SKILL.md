---
name: codex-review
description: >-
  Run a read-only OpenAI Codex code review (`codex_review`) or steerable adversarial design review (`codex_adversarial_review`) against local uncommitted changes or a branch diff. Use when the user asks Codex to review code, challenge an implementation or design, or pressure-test edge cases before shipping.
---

# Codex Review & Adversarial Review

Use the `codex-companion` MCP server tools for read-only Codex reviews.

## Choosing the Right Tool

- **`codex_review`**: Standard read-only built-in Codex review (uncommitted changes or `--base <ref>` branch diff). Does not accept custom focus text.
- **`codex_adversarial_review`**: Steerable challenge review that questions architecture, tradeoffs, hidden assumptions, race conditions, auth boundaries, and failure modes. Accepts `focus` text and returns structured severity-ordered findings.

## Foreground vs Background Execution

- If the user explicitly asks to wait / run in foreground, pass `background: false`.
- If the user explicitly asks to run in the background, pass `background: true`.
- Otherwise, estimate diff size first (`git status --short --untracked-files=all` and `git diff --shortstat` / `git diff --shortstat <base>...HEAD`):
  - Recommend waiting only when changes are clearly small (roughly 1–2 files).
  - For larger or unclear diffs, recommend running in the background.
  - Use `ask_question` once with the recommended option first (`Wait for results` vs `Run in background`).

## Strict Output & Safety Rules

- Always pass the repository's absolute path as `cwd`.
- Present Codex's output verbatim: preserve verdict, summary, findings ordered by severity, exact file paths, line numbers, and next steps.
- If run in the background, report the returned `jobId` and remind the user they can check progress via `codex_job_status` and read the result via `codex_job_result`.
- **CRITICAL**: Both tools are strictly read-only. After presenting review findings, STOP. Do NOT modify files or auto-apply fixes until the user explicitly chooses which findings to fix.
