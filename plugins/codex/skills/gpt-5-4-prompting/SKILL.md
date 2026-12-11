---
name: gpt-5-4-prompting
description: >-
  Guidance for composing compact, XML-block-structured Codex and GPT-5.4 prompts for coding, review, diagnosis, and research tasks when delegating via `codex_rescue`.
---

# GPT-5.4 Prompting

Use this skill when composing prompts for `codex_rescue` or other Codex / GPT-5.4 task handoffs.

Prompt Codex like an operator, not a collaborator. Keep prompts compact and block-structured with XML tags. State the task, the output contract, the follow-through defaults, and the small set of extra constraints that matter.

Core rules:
- Prefer one clear task per Codex run. Split unrelated asks into separate runs.
- Tell Codex what done looks like. Do not assume it will infer the desired end state.
- Add explicit grounding and verification rules for any task where unsupported guesses would hurt quality.
- Prefer better prompt contracts over raising reasoning effort or adding long prose explanations.
- Use XML tags consistently so the prompt has stable internal structure.

Default prompt recipe:
- `<task>`: the concrete job and the relevant repository or failure context.
- `<structured_output_contract>` or `<compact_output_contract>`: exact shape, ordering, and brevity requirements.
- `<default_follow_through_policy>`: what Codex should do by default instead of asking routine questions.
- `<verification_loop>` or `<completeness_contract>`: required for debugging, implementation, or risky fixes.
- `<grounding_rules>` or `<citation_rules>`: required for review, research, or anything that could drift into unsupported claims.

When to add blocks:
- Coding or debugging: add `completeness_contract`, `verification_loop`, and `missing_context_gating`.
- Review or adversarial review: add `grounding_rules`, `structured_output_contract`, and `dig_deeper_nudge`.
- Research or recommendation tasks: add `research_mode` and `citation_rules`.
- Write-capable tasks: add `action_safety` so Codex stays narrow and avoids unrelated refactors.

How to choose tool & prompt shape:
- Use `codex_review` or `codex_adversarial_review` when reviewing local git changes — those tools already carry built-in review contracts.
- Use `codex_rescue` when the task is diagnosis, planning, research, or implementation and you need direct control over the prompt.
- Use `codex_rescue` with `resume_last: true` for follow-ups on the same Codex thread; send only the delta instruction.

References:
- Reusable XML blocks: [references/prompt-blocks.md](./references/prompt-blocks.md)
- End-to-end prompt recipes: [references/codex-prompt-recipes.md](./references/codex-prompt-recipes.md)
- Common antipatterns: [references/codex-prompt-antipatterns.md](./references/codex-prompt-antipatterns.md)
