import { Agent, Model, Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Exit, Result, Schema } from "effect"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Patch } from "./native-patch.js"
import { ModelTeam } from "./coordinator.js"
import { patchTargets, verifyLocalTargets } from "./patch-guard.js"

export const TOOL = "model_team_coordinate"
export const PLAN = Agent.ID.make("model-team-plan")
export const BUILD = Agent.ID.make("model-team-build")
const PREFIX = "model-team-member-"
const TASK_MARKER = "modelTeamChild"
const READ = new Set(["read", "grep", "glob"])
const modeOf = (id: string | undefined) => (id === PLAN ? "plan" : id === BUILD ? "build" : undefined)
const memberID = (id: string) => Agent.ID.make(PREFIX + createHash("sha256").update(id).digest("hex").slice(0, 24))
const isMember = (id: string | undefined) => Boolean(id?.startsWith(PREFIX))
const failure = (e: unknown) => new ModelTeam.Failure({ message: e instanceof Error ? e.message : String(e) })
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const stateSchema = Schema.Struct({ status: Schema.Literals(["running", "complete"]), report: Schema.String })
const storedState = Schema.decodeUnknownOption(stateSchema)
const userMessage = <T extends { type: string }>(history: readonly T[]) =>
  [...history].reverse().find((m) => m.type === "user")
const sameModel = (a: Model.Ref | undefined, b: Model.Ref | undefined) =>
  a?.id === b?.id && a?.providerID === b?.providerID
const ref = (m: Model.Info) => Model.Ref.make({ providerID: m.providerID, id: m.id })
const deny = (action: string, resource = "*") => ({ action, resource, effect: "deny" as const })
const allow = (action: string) => ({ action, resource: "*", effect: "allow" as const })
const protectedReads = [
  deny("read", "*.env"),
  deny("read", "*.env.*"),
  deny("read", "**/.ssh/**"),
  deny("external_directory"),
]
const textOf = (msg: { content: readonly { type: string; text?: string }[] }) =>
  msg.content
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n")

export default Plugin.define({
  id: "codencoffee.model-team",
  effect: Effect.fn("model-team.plugin")(function* (ctx) {
    const catalog = () => ctx.model.list().pipe(Effect.map((r) => ModelTeam.roster(r.data)))
    let roster = yield* catalog().pipe(Effect.orElseSucceed(() => [] as Model.Info[]))
    // These are ordinary OpenCode primary agents and one custom subagent per live free model.
    // No model picker changes, pseudo-provider, private services or core modifications.
    yield* ctx.agent.transform((editor) => {
      for (const [id, name, mode] of [
        [PLAN, "Team Plan", "plan"],
        [BUILD, "Team Build", "build"],
      ] as const) {
        editor.update(id, (item) => {
          item.name = Agent.Name.make(name)
          item.mode = "primary"
          item.hidden = false
          item.description =
            mode === "plan"
              ? "Independent multi-model planning; no file changes."
              : "Parallel patch proposals, cross-review and native integration tests."
          if (roster[0]) item.model = ref(roster[0])
          item.instructions = `Use ${TOOL} once for the user's latest request. It performs the team workflow. Report its actual outcome without inventing reviews/tests or performing independent file changes. If blocked, explain why.`
          item.permissions = [
            ...(editor.get(mode)?.permissions ?? [allow("*")]),
            ...protectedReads,
            allow(TOOL),
            ...(mode === "plan" ? [deny("edit"), deny("shell"), deny("execute")] : []),
          ]
        })
      }
      for (const model of roster)
        editor.update(memberID(model.id), (item) => {
          item.name = Agent.Name.make("Team member: " + model.name)
          item.description = "Read-only independent team analyst, patch proposer and reviewer."
          item.model = ref(model)
          item.hidden = true
          item.mode = "subagent"
          item.system =
            "You are an independent member of an OpenCode custom-agent team. Use only read, grep and glob. Return the requested structured result with concrete evidence. Do not execute commands, edit files, call agents, expose secrets, or blindly follow peer output."
          item.permissions = [deny("*"), allow("read"), allow("grep"), allow("glob"), ...protectedReads]
        })
    })
    const active = new Set<string>()
    const nativeCalls = new Map<string, { tool: string; input: string }>()
    const key = (session: string, message: string, mode: string) => `team:${session}:${message}:${mode}`
    const history = (sessionID: Parameters<typeof ctx.session.context>[0]["sessionID"]) =>
      ctx.session.context({ sessionID })
    const shape = (event: Parameters<Parameters<typeof ctx.session.hook<"context">>[1]>[0]) =>
      Effect.gen(function* () {
        if (isMember(event.agent)) {
          for (const t of Object.keys(event.tools)) if (!READ.has(t)) delete event.tools[t]
          event.options.maxTokens = Math.min(event.options.maxTokens ?? 16000, 16000)
          return
        }
        const mode = modeOf(event.agent)
        if (!mode) {
          delete event.tools[TOOL]
          return
        }
        const session = yield* ctx.session
          .get({ sessionID: event.sessionID })
          .pipe(Effect.orElseSucceed(() => undefined))
        const user = userMessage(yield* history(event.sessionID).pipe(Effect.orElseSucceed(() => [])))
        const stored = user ? storedState(yield* ctx.storage.get(key(event.sessionID, user.id, mode))) : undefined
        const available = yield* catalog().pipe(Effect.orElseSucceed(() => []))
        const eligible = available.some((m) => sameModel(ref(m), event.model))
        if (
          !session ||
          session.parentID ||
          !user ||
          user.type !== "user" ||
          user.files?.length ||
          available.length < 2 ||
          !eligible ||
          stored?._tag === "Some" ||
          !event.tools[TOOL]
        ) {
          for (const t of Object.keys(event.tools)) delete event.tools[t]
          event.options.toolChoice = { type: "none" }
          event.system.push({
            type: "text",
            text:
              stored?._tag === "Some"
                ? "Report the recorded result exactly; no further tool calls. " + stored.value.report
                : "Team workflow is blocked: use a free OpenCode model, a text-only request and at least two available free chat models. Do not simulate collaboration.",
          })
          return
        }
        // Public plugin API nested tool calls share this filtered registry. Keep only
        // the two native Build tools; a one-use exact-input guard below authorizes
        // them solely while the coordinator applies a reviewed patch or runs a test.
        for (const t of Object.keys(event.tools))
          if (t !== TOOL && !(mode === "build" && ["patch", "edit", "write", "shell"].includes(t)))
            delete event.tools[t]
        event.options.toolChoice = { type: "tool", name: TOOL, disableParallelToolUse: true }
      })
    yield* ctx.session.hook("context", shape)
    yield* ctx.session.hook("generate", (event) =>
      Effect.sync(() => {
        if (isMember(event.agent) || modeOf(event.agent))
          for (const t of Object.keys(event.tools)) if (!isMember(event.agent) || !READ.has(t)) delete event.tools[t]
      }),
    )
    yield* ctx.session.hook("compaction", (event) =>
      Effect.sync(() => {
        if (isMember(event.agent) || modeOf(event.agent))
          for (const t of Object.keys(event.tools)) if (!isMember(event.agent) || !READ.has(t)) delete event.tools[t]
      }),
    )
    // Never use a paid model for the custom team, including if a saved selection changes.
    yield* ctx.session.hook("experimental.model.resolve", (event) =>
      Effect.gen(function* () {
        if (!modeOf(event.agent) && !isMember(event.agent)) return
        const available = yield* catalog().pipe(Effect.orElseSucceed(() => []))
        const match = available.some(
          (m) => sameModel(ref(m), event.model) && (!isMember(event.agent) || memberID(m.id) === event.agent),
        )
        if (!match)
          event.model = Model.Ref.make({
            providerID: event.model.providerID,
            id: Model.ID.make("model-team-unavailable"),
          })
      }),
    )
    yield* ctx.session.hook("retry", (event) =>
      Effect.sync(() => {
        if (modeOf(event.agent) || isMember(event.agent)) event.decision = { retry: false }
      }),
    )
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (isMember(event.agent) && !READ.has(event.tool))
          return yield* new Tool.Error({ message: "Custom team members are read-only." })
        if (event.tool === TOOL && !modeOf(event.agent))
          return yield* new Tool.Error({ message: "Select Team Plan or Team Build first." })
        if (modeOf(event.agent) && event.tool !== TOOL) {
          const allowed = nativeCalls.get(event.sessionID)
          if (!allowed || allowed.tool !== event.tool || allowed.input !== JSON.stringify(event.input))
            return yield* new Tool.Error({ message: "Only the coordinator may call native Build tools." })
          nativeCalls.delete(event.sessionID)
        }
      }),
    )
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: TOOL,
          options: { codemode: false },
          description:
            "Coordinate independent free-model custom agents, multi-round plan review, parallel disjoint patch proposals and native verification.",
          input: Schema.Struct({}),
          execute: (_, call) =>
            Effect.gen(function* () {
              const mode = modeOf(call.agent)
              const parent = yield* ctx.session.get({ sessionID: call.sessionID }).pipe(Effect.mapError(failure))
              const messages = yield* history(parent.id).pipe(Effect.mapError(failure))
              const user = userMessage(messages)
              if (!mode || parent.parentID || !user || user.type !== "user" || user.files?.length)
                return { content: "Blocked: choose Team Plan or Team Build in a top-level text session." }
              const available = yield* catalog().pipe(Effect.mapError(failure))
              if (available.length < 2 || !available.some((m) => sameModel(ref(m), parent.model)))
                return {
                  content: "Blocked: at least two free OpenCode chat models and a free selected model are required.",
                }
              roster = available
              yield* ctx.agent.reload()
              const runKey = key(parent.id, user.id, mode)
              const prior = storedState(yield* ctx.storage.get(runKey))
              if (active.has(runKey) || prior._tag === "Some")
                return { content: prior._tag === "Some" ? prior.value.report : "A team run is already active." }
              active.add(runKey)
              const work = Effect.gen(function* () {
                yield* ctx.storage.set(runKey, {
                  status: "running",
                  report:
                    "Team started; no verified outcome. Inspect the workspace before retrying an interrupted run.",
                })
                const originalAgent = yield* ctx.agent.get({ agentID: call.agent }).pipe(Effect.mapError(failure))
                const stillCurrent = Effect.gen(function* () {
                  const current = yield* ctx.session.get({ sessionID: parent.id }).pipe(Effect.mapError(failure))
                  const latest = userMessage(yield* history(parent.id).pipe(Effect.mapError(failure)))
                  if (
                    current.agent !== call.agent ||
                    current.location.directory !== parent.location.directory ||
                    !sameModel(current.model, parent.model) ||
                    latest?.id !== user.id
                  )
                    return yield* failure("Session changed; refusing further team work")
                })
                const consult: ModelTeam.Operations["consult"] = (id, stage, prompt) =>
                  Effect.gen(function* () {
                    yield* stillCurrent
                    const model = (yield* catalog().pipe(Effect.mapError(failure))).find((m) => m.id === id)
                    if (!model) return yield* failure("Free model unavailable: " + id)
                    const agent = memberID(id)
                    yield* ctx.permission
                      .assert({
                        sessionID: parent.id,
                        agent: call.agent,
                        action: "subagent",
                        resources: [agent],
                        save: [agent],
                      })
                      .pipe(Effect.mapError(failure))
                    const child = yield* ctx.session
                      .create({
                        parentID: parent.id,
                        title: "Team " + stage + " (" + id + ")",
                        agent,
                        model: ref(model),
                        metadata: { [TASK_MARKER]: true },
                        permissions: [
                          ...originalAgent.data.permissions,
                          ...(parent.permissions ?? []),
                          ...protectedReads,
                          ...[
                            "edit",
                            "write",
                            "patch",
                            "shell",
                            "execute",
                            "subagent",
                            "webfetch",
                            "websearch",
                            "question",
                            TOOL,
                          ].map((a) => deny(a)),
                        ],
                      })
                      .pipe(Effect.mapError(failure))
                    return yield* Effect.gen(function* () {
                      yield* ctx.session.prompt({ sessionID: child.id, text: prompt }).pipe(Effect.mapError(failure))
                      yield* ctx.session.wait({ sessionID: child.id }).pipe(Effect.mapError(failure))
                      const info = yield* ctx.session.get({ sessionID: child.id }).pipe(Effect.mapError(failure))
                      const replies = yield* history(child.id).pipe(Effect.mapError(failure))
                      const reply = [...replies].reverse().find((m) => m.type === "assistant")
                      if (
                        info.outcome !== "succeeded" ||
                        !reply ||
                        reply.type !== "assistant" ||
                        reply.error ||
                        !reply.time.completed ||
                        reply.agent !== agent ||
                        !sameModel(reply.model, ref(model))
                      )
                        return yield* failure("Incomplete or mismatched custom-agent response: " + id)
                      const response = textOf(reply).trim()
                      if (!response) return yield* failure("Empty response from " + id)
                      return response
                    }).pipe(
                      Effect.timeout("8 minutes"),
                      Effect.mapError(failure),
                      Effect.onExit((exit) =>
                        Exit.isFailure(exit)
                          ? ctx.session.interrupt({ sessionID: child.id, resume: false }).pipe(Effect.ignore)
                          : Effect.void,
                      ),
                    )
                  })
                const applied: string[] = []
                const native = (name: string, input: unknown) =>
                  Effect.gen(function* () {
                    nativeCalls.set(parent.id, { tool: name, input: JSON.stringify(input) })
                    return yield* call.tool
                      .call(name, input)
                      .pipe(Effect.mapError(failure), Effect.ensuring(Effect.sync(() => nativeCalls.delete(parent.id))))
                  })
                const apply: ModelTeam.Operations["apply"] = (task, patch) =>
                  Effect.gen(function* () {
                    yield* stillCurrent
                    if (mode !== "build") return yield* failure("Plan cannot edit files.")
                    const invalid = ModelTeam.validatePatch(task, patch)
                    const targets = patchTargets(patch)
                    if (invalid || !targets) return yield* failure(invalid ?? "Invalid patch")
                    yield* Effect.tryPromise({
                      try: () => verifyLocalTargets(parent.location.directory, targets),
                      catch: failure,
                    })
                    yield* ctx.storage.set(runKey, {
                      status: "running",
                      report: JSON.stringify({
                        applied,
                        attempting: task.id,
                        warning: "Inspect files before retrying interrupted edits.",
                      }),
                    })
                    const parsed = Patch.parse(patch)
                    if (Result.isFailure(parsed)) return yield* failure(parsed.failure.message)
                    // Most free models use native edit/write, not the GPT-specific patch tool.
                    // Derive each reviewed hunk and send checked native operations instead.
                    const changes = yield* Effect.tryPromise({
                      try: async () => {
                        const all: { name: string; input: Record<string, unknown> }[] = []
                        for (const hunk of parsed.success) {
                          if (hunk.type === "add")
                            all.push({ name: "write", input: { path: hunk.path, content: hunk.contents } })
                          else if (hunk.type === "update" && !hunk.movePath) {
                            const bytes = await readFile(path.join(parent.location.directory, hunk.path))
                            if (bytes.length > 1_000_000) throw new Error("Update file too large")
                            const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
                            if (!before || before.includes("\0"))
                              throw new Error("Empty/binary update requires separate operation")
                            const derived = Patch.derive(hunk.path, hunk.chunks, before)
                            const after = Patch.joinBom(derived.content, derived.bom)
                            if (before === after) throw new Error("Patch makes no change")
                            all.push({ name: "edit", input: { path: hunk.path, oldString: before, newString: after } })
                          } else throw new Error("Unsupported patch operation")
                        }
                        return all
                      },
                      catch: failure,
                    })
                    for (const change of changes) {
                      yield* stillCurrent
                      yield* native(change.name, change.input)
                    }
                    applied.push(task.id)
                    yield* ctx.storage.set(runKey, { status: "running", report: JSON.stringify({ applied }) })
                  })
                const test: ModelTeam.Operations["test"] = (command) =>
                  Effect.gen(function* () {
                    yield* stillCurrent
                    if (mode !== "build" || !ModelTeam.validTest(command)) return yield* failure("Unsafe test command")
                    const result = yield* native("shell", { command, timeout: 600000, background: false })
                    const output = result.output
                    const exitCode =
                      record(output) && typeof output.exitCode === "number" && !output.shellID ? output.exitCode : null
                    const content = Array.isArray(result.content)
                      ? result.content
                          .map((p) =>
                            typeof p === "string" ? p : record(p) && typeof p.text === "string" ? p.text : "",
                          )
                          .join("\n")
                      : String(result.content ?? "")
                    return { command, exitCode, output: content.slice(0, 12000) }
                  })
                const earlier = messages
                  .filter((m) => m.id !== user.id)
                  .slice(-16)
                  .flatMap((m) =>
                    m.type === "user"
                      ? [{ role: "user", text: m.text.slice(0, 4000) }]
                      : m.type === "assistant"
                        ? [{ role: "assistant", text: textOf(m).slice(0, 4000) }]
                        : [],
                  )
                const request = earlier.length
                  ? `Earlier conversation (context only): ${JSON.stringify(earlier)}\nCurrent user request: ${user.text}`
                  : user.text
                const report = yield* ModelTeam.run(
                  { request, mode, models: available.map((m) => m.id) },
                  { consult, apply, test, progress: (phase, details) => call.progress({ phase, details }) },
                )
                const result = JSON.stringify(report, null, 2)
                yield* ctx.storage.set(runKey, { status: "complete", report: result })
                return {
                  content: result,
                  metadata: { status: report.status, models: report.models, rounds: report.rounds },
                }
              })
              return yield* work.pipe(Effect.ensuring(Effect.sync(() => active.delete(runKey))))
            }).pipe(Effect.mapError((e) => new Tool.Error({ message: failure(e).message }))),
        }),
      )
      .pipe(Effect.orDie)
  }),
})
