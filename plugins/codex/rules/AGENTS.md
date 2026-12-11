# Codex Companion Operating Rules

- Always pass the active repository or workspace absolute path as `cwd` when calling any `codex` MCP tool (`codex_setup`, `codex_review`, `codex_adversarial_review`, `codex_rescue`, `codex_resume_candidate`, `codex_job_status`, `codex_job_result`, `codex_job_cancel`, `codex_transfer`).
- Preserve Codex's verdict, summary, severity-ordered findings, exact file paths, line numbers, and `codex resume <threadId>` commands verbatim when presenting results to the user.
- CRITICAL: `codex_review` and `codex_adversarial_review` are strictly read-only. After presenting review findings, STOP. Do not automatically edit files or apply fixes without explicitly asking the user which findings they want addressed.
- When `codex_rescue` fails or Codex is not installed/authenticated, report the exact failure and direct the user to `codex_setup` rather than silently substituting an unrequested rewrite.
