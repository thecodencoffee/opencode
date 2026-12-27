# OpenCode Model Team

An opt-in OpenCode V2 plugin implemented using the documented custom-agent and Effect plugin APIs. No changes to OpenCode's core or model selector are required.

## Install

Requires OpenCode 2.6.7 (V2) or a compatible release of the Effect plugin API. Copy the four runtime files into the project-specific plugin directory:

```sh
mkdir -p .opencode/plugins/model-team
cp /path/to/model-team/{index.ts,coordinator.ts,patch-guard.ts,native-patch.ts} .opencode/plugins/model-team/
```

Do not overwrite an existing installation unless you intend to upgrade it. For global installation, use `~/.config/opencode/plugins/model-team/` instead. Restart OpenCode if the agent list does not refresh. This uses the built-in plugin discovery mechanism and requires no additional service or credentials.

## Use

Open a project and select **Team Plan** or **Team Build** from the normal **agent selector** (not the model selector). Keep an available free OpenCode model selected. Plan and Build remain unchanged for ordinary single-model sessions.

Each team member is a real custom subagent with its own explicitly assigned free OpenCode model. The roster uses the server's available model catalog, requires text/tool support, excludes deprecated/disabled models and requires explicit zero input/output/cache pricing. A minimum of two models is required. There is no paid-provider fallback, quota bypass, account rotation or implicit billable model selection.

Team Plan runs independent proposals, synthesis and evidence-based objections for three to six rounds. Every available participant must approve the final candidate. Team Build uses the same reviewed plan and divides disjoint files into dependency-ordered tasks. Up to three consultations run concurrently. Workers propose patches without writing, distinct reviewers inspect exact changes, and the coordinator applies accepted proposals with native permission-aware edit/write tools. It runs real test commands through the native shell and all models review the integrated result.

A failed model, objection, invalid change or failed test results in a blocked report. An interrupted run is not automatically reapplied. Already integrated edits remain for inspection.

## Verification

Tested with the original upstream V2.6.7 core at commit `af5bda3928d4ed0e56f322a17b69e6ec3ca4de53`:

- 12 unit tests passed (54 assertions).
- 4 actual OpenCode plugin/session integration tests passed (148 assertions): two-model Plan, parallel Build with actual native writes and real Bun tests, full ten-model catalog Plan, and Build updating an existing file via native edit.
- TypeScript checking passed against the host plugin API.

The provider responses in the integration test use OpenCode's deterministic TestLLM fixture, not live hosted inference. **Live multi-model inference and desktop UI display remain unverified.** Free message limits still apply; the plugin stops instead of retrying on a quota failure.

## Maintainer tests

The integration harness uses OpenCode's existing testing infrastructure; it is not needed at runtime. In a disposable checkout of the exact upstream commit with dependencies installed:

```sh
# Copy this extension directory to extensions/model-team in the checkout.
# Use the monorepo's existing dependency symlinks for local source tests.
ln -s ../../packages/core/node_modules extensions/model-team/node_modules
(cd extensions/model-team && bun test --root . coordinator.test.ts patch-guard.test.ts)
cp extensions/model-team/host-integration.fixture.ts packages/core/test/plugin/custom-agent-team-external.test.ts
(cd packages/core && bun test --timeout 120000 test/plugin/custom-agent-team-external.test.ts)
```

Use an isolated test checkout, not your production repository. The copied integration fixture runs the ordinary external plugin loader and real child sessions against the original core.

## Boundaries

The plugin is intended for local text coding sessions. Attachments, remote-machine editing, nonstandard test commands, destructive file operations and symlink targets are not supported. Native permissions remain in force; team analysis must not be treated as a security guarantee. Existing files are preflighted and native edits use the original text; concurrent external changes can still interrupt integration. Only use free hosted models for project material you are allowed to share with those providers.

The patch parser is adapted from OpenCode's MIT-licensed patch utility, with the upstream license included. See [OpenCode agents](https://opencode.ai/docs/agents/) and [Effect plugins](https://opencode.ai/docs/build/plugins/effect/).
