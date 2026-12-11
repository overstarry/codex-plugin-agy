---
name: codex-jobs
description: >-
  Check status, wait for completion, fetch stored final results, or cancel background OpenAI Codex jobs using `codex_job_status`, `codex_job_result`, and `codex_job_cancel`. Use whenever the user asks about running Codex tasks, job status, results, or cancelling a Codex run.
---

# Codex Background Job Management

Manage active and recent Codex jobs for the current workspace through the `codex-companion` MCP tools. Always pass the workspace absolute path as `cwd`.

## Operations

- **List jobs or check one job**: Call `codex_job_status` (`{ cwd, job_id?, all?, wait?, timeout_ms? }`).
  - When listing without `job_id`, preserve the job ID, kind, status, phase, elapsed/duration, Codex session ID, summary, and follow-up actions cleanly.
  - Use `wait: true` with a specific `job_id` if the user asks to wait until that background job finishes.
- **Fetch finished output**: Call `codex_job_result` (`{ cwd, job_id? }`).
  - Present the full stored payload verbatim — do not condense findings, file paths, line numbers, errors, or the `codex resume <threadId>` command.
- **Cancel an active job**: Call `codex_job_cancel` (`{ cwd, job_id? }`).
  - Interrupts the active Codex turn cleanly and marks the job cancelled.
