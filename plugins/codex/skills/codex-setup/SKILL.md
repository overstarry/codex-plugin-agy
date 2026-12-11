---
name: codex-setup
description: >-
  Check local OpenAI Codex CLI installation, authentication, and MCP runtime pool readiness via `codex_setup`, offer npm installation if Codex is missing, and enable or disable the optional stop-time Codex review gate.
---

# Codex Setup & Review Gate

Use `codex_setup` from the `codex-companion` MCP server to diagnose readiness or toggle the optional stop-time review gate.

## Steps

1. Call `codex_setup` with `{ cwd }` (and `enable_review_gate: true` or `disable_review_gate: true` if requested).
2. If `codex.available` is `false` and `npm.available` is `true`:
   - Use `ask_question` once with:
     - `Install Codex (Recommended)`
     - `Skip for now`
   - If the user chooses install, run `npm install -g @openai/codex` via `run_command`, then call `codex_setup` again.
3. If Codex is installed but `auth.loggedIn` is `false`:
   - Preserve the exact login guidance (`codex login`, `--device-auth`, or `--with-api-key`) without inventing alternate auth flows.
4. When enabling the stop-time review gate, remind the user that it triggers a read-only Codex review at the end of edit-producing turns and can increase Codex usage consumption.
