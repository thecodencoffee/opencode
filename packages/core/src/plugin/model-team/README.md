# Coordinated free-model Plan and Build

This fork extends the existing Plan and Build agents when a user explicitly selects **Multi-Model** in the existing model picker. This local selection appears under OpenCode only when at least two eligible free models are available. All individual models retain the upstream single-model workflow. Hide Multi-Model with `OPENCODE_DISABLE_MODEL_TEAM=1` on the **service** process (restart the service after changing it). No separate API keys, provider substitution, paid fallback, or model list maintenance are required. The runtime catalog is authoritative. Models absent from the catalog, paid tiers, unknown prices, disabled and deprecated entries cannot join the panel. At least two distinct models are required. Free pricing and service availability may change, and normal provider rate limits apply. Budget for many provider requests and extended latency. Text prompts and repository context are supported; a prompt requiring an attachment is blocked rather than pretending to read it.

## Plan

Each eligible model contributes a fresh independent proposal before seeing the other members' work. A rotating synthesizer combines those proposals and sends the exact candidate to every model for evidence-based critique. The candidates are revised in a minimum of three and maximum of six rounds; material objections require correction, not a majority vote. Every participant must approve without unresolved issues before the final plan can be described as verified by the panel. Missing, timed-out, unavailable, or malformed model results stop the run. No files or shell commands are changed or executed by Plan members.

## Build

Build starts with the same deliberation. The voted task graph has explicit file ownership, dependency edges, acceptance criteria and test commands. Ready tasks are assigned round-robin to distinct model-backed child sessions, up to three active consultations at a time. Each agent works on an isolated **patch proposal**, not an uncontrolled shared mutable directory. Other models receive the exact patch and review it independently; up to three attempts are allowed. A patch cannot touch unassigned paths or use an environment override, delete, rename, or overwrite an existing file with an add operation. Disjoint verified patches are applied serially through the existing permission-aware patch tool. The next wave sees the integrated source. The existing shell tool runs the actual repository tests; only a completed zero exit status counts as a pass. All models then review the integrated result and test evidence. Failures or objections leave a blocked report, not a success claim. Already applied edits are intentionally retained for user inspection, rather than an unsafe automatic rollback.

## Boundaries and lifecycle

Original session permission rules still apply. Members are restricted to native read, grep and glob tools; they can't recurse, run shell, or edit files. The outer model is allowed only the coordinator for the initial request, and only a final textual report after it settles. The outer request uses a real free model that supports the coordinator tool. The saved Multi-Model selection remains unchanged and its local ID is never sent to a provider. Each child request is a genuine native OpenCode session routed through OpenCode's existing provider implementation, with its own transcript. The roster and review/test evidence appear in the coordinator tool result. Cancellation interrupts active child sessions. A durable marker protects against automatic duplicate edits after a crash: an interrupted run is not resumed automatically and the user must check the workspace before explicitly starting another request. New steering or a changed agent stops subsequent integration. This is permission-based isolation, not an OS sandbox; run OpenCode in a trusted or isolated environment, and remember your prompt and relevant context are sent to several free models. Do not use this mode for sensitive data you cannot share with the configured provider. See the project's security policy.

## Verification

From `packages/core`, run:

```sh
bun test test/plugin/model-team.test.ts test/plugin/model-team-e2e.test.ts
bun run typecheck:tsc
```

The unit suite covers model eligibility, multiple rounds, parallel dependency scheduling, independent rejection/rework, missing models, unsafe patches and failed tests. The integration suite uses OpenCode's real native session runner, registry, permissions and patch tool with deterministic TestLLM responses. It checks that Plan creates no project files and Build creates independent files through actual patch calls and executes a real `bun test` command. These tests do not claim to test hosted free model availability, output quality, or quota behavior; verify those separately using the normal OpenCode service on a disposable project.
