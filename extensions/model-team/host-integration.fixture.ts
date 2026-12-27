import { ensurePluginRuntime } from "@opencode/plugin/runtime"
ensurePluginRuntime()
import { describe, expect } from "bun:test"
import path from "path"
import { mkdir, copyFile } from "node:fs/promises"
import { Effect, Layer } from "effect"
import { AIError, Message } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelTeam } from "../../../../extensions/model-team/coordinator"
import { TOOL, PLAN, BUILD } from "../../../../extensions/model-team/index"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("finished", "final") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
    ]),
  ),
)
const ids = ["mimo-v2.6-flash-free", "deepseek-v4.1-flash-free"]
const candidate = {
  summary: "Create and test two files",
  tasks: [
    { id: "a", title: "Add A", files: ["a.ts"], dependsOn: [], acceptance: "Export the number 1" },
    { id: "b", title: "Add B", files: ["b.ts"], dependsOn: [], acceptance: "Export the number 2" },
  ],
  tests: ["bun test"],
}
const memberResult = (prompt: string) => {
  if (prompt.includes("exact OpenCode patch")) {
    const isA = prompt.includes('Your assigned task only:{"id":"a"')
    return JSON.stringify({
      patch: `*** Begin Patch\n*** Add File: ${isA ? "a" : "b"}.ts\n+export const value = ${isA ? 1 : 2}\n*** End Patch`,
      summary: "Add export",
    })
  }
  if (prompt.includes("Synthesize one concrete candidate")) return JSON.stringify(candidate)
  if (prompt.includes("Review the exact candidate independently"))
    return JSON.stringify({
      approved: true,
      issues: [],
      evidence: ["Verified the exact assigned file and acceptance criterion."],
    })
  return JSON.stringify({ proposal: "Add disjoint exports", evidence: ["The task needs two files"], concerns: [] })
}

describe("standalone custom-agent team integration", () => {
  for (const scenario of [
    "plan",
    "build",
    "plan-all",
    "build-update",
    "outer-fallback",
    "member-fallback",
    "custom-fallback",
    "lead-fallback",
    "all-fallback",
  ] as const)
    it.live(
      `coordinates real native child sessions in ${scenario} mode`,
      () =>
        Effect.gen(function* () {
          const mode = scenario.startsWith("build") ? "build" : "plan"
          const tmp = yield* tmpdirScoped()
          yield* Effect.promise(async () => {
            const dest = path.join(tmp.path, ".opencode/plugins/model-team")
            await mkdir(dest, { recursive: true })
            for (const file of ["index.ts", "coordinator.ts", "patch-guard.ts", "native-patch.ts", "availability.ts"])
              await copyFile(
                path.resolve(import.meta.dir, "../../../../extensions/model-team", file),
                path.join(dest, file),
              )
          })
          yield* Effect.promise(() =>
            Bun.write(
              path.join(tmp.path, "integration.test.ts"),
              'import {test,expect} from "bun:test"; import {value as a} from "./a"; import {value as b} from "./b"; test("integrated exports",()=>expect(a+b).toBe(3));',
            ),
          )
          if (scenario === "build-update")
            yield* Effect.promise(() => Bun.write(path.join(tmp.path, "a.ts"), "export const value = 0\n"))
          if (scenario.includes("fallback"))
            yield* Effect.promise(() =>
              Bun.write(
                path.join(tmp.path, "opencode.json"),
                JSON.stringify({
                  providers: {
                    "fixture-local": {
                      name: "Fixture local models",
                      package: "@opencode/ai/providers/openai-compatible",
                      settings: { baseURL: "http://127.0.0.1:9/v1", apiKey: "test-only" },
                      models: {
                        "local-one": {
                          cost: { input: 0, output: 0 },
                          capabilities: { tools: true, input: ["text"], output: ["text"] },
                          limit: { context: 32000, output: 8192 },
                        },
                        "local-two": {
                          cost: { input: 0, output: 0 },
                          capabilities: { tools: true, input: ["text"], output: ["text"] },
                          limit: { context: 32000, output: 8192 },
                        },
                      },
                    },
                  },
                  agents: {
                    architect: { mode: "subagent", model: "fixture-local/local-one", system: "Fixture architect role" },
                    reviewer: { mode: "subagent", model: "fixture-local/local-two", system: "Fixture reviewer role" },
                  },
                }),
              ),
            )
          const location = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
          const locations = yield* LocationServiceMap.Service
          yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))

          // The bundled real catalog is used, but the offline fixture deliberately enables only two of its free models.
          if (scenario !== "plan-all")
            yield* Model.Service.use((models) =>
              models.transform((editor) => {
                for (const item of editor.list(Provider.ID.make("opencode")))
                  if (!ids.includes(item.id))
                    editor.update(item.providerID, item.id, (model) => {
                      model.enabled = false
                    })
              }),
            ).pipe(Effect.provide(locations.get(location)))
          const available = yield* Model.Service.use((models) => models.available()).pipe(
            Effect.provide(locations.get(location)),
          )
          const expected = ModelTeam.roster(available)
            .map((m) => String(m.id))
            .sort()
          if (scenario === "plan-all") expect(expected.length).toBeGreaterThan(2)
          else expect(expected).toEqual([...ids].sort())
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({
            location,
            title: "Team fixture",
            agent: mode === "plan" ? PLAN : BUILD,
            model:
              scenario === "member-fallback"
                ? Model.Ref.make({ providerID: Provider.ID.make("fixture-local"), id: Model.ID.make("local-one") })
                : Model.Ref.make({ providerID: Provider.ID.make("opencode"), id: Model.ID.make(ids[0]!) }),
          })
          const llm = yield* TestLLM.Test
          const participants = new Set<string>()
          const parentToolSets: string[][] = []
          let serial = 0
          let quotaCalls = 0
          yield* llm.serve((req) => {
            const system = JSON.stringify(req.system)
            const prompt = req.messages
              .filter((m) => m.role === "user")
              .map((m) => Message.text(m))
              .join("\n")
            const member = system.includes("independent member of an OpenCode custom-agent team")
            const coordinator = req.tools.some((t) => t.name === TOOL)
            const limited =
              (scenario === "outer-fallback" && ids.includes(req.model.id) && coordinator) ||
              ((scenario === "member-fallback" || scenario === "lead-fallback" || scenario === "all-fallback") &&
                ids.includes(req.model.id) &&
                member) ||
              ((scenario === "custom-fallback" || scenario === "all-fallback") &&
                req.model.id.startsWith("local-") &&
                member)
            if (limited) {
              quotaCalls++
              return TestLLM.failAfter(
                new AIError({
                  reason: new AIError.RateLimit({ message: "Fixture provider quota exhausted", retryAfterMs: 300_000 }),
                }),
              )
            }
            if (member) {
              participants.add(req.model.id)
              expect(req.tools.every((t) => ["read", "grep", "glob"].includes(t.name))).toBe(true)
              let output = memberResult(prompt)
              if (
                scenario === "build-update" &&
                prompt.includes("exact OpenCode patch") &&
                prompt.includes('Your assigned task only:{"id":"a"')
              ) {
                output = JSON.stringify({
                  patch:
                    "*** Begin Patch\n*** Update File: a.ts\n@@\n-export const value = 0\n+export const value = 1\n*** End Patch",
                  summary: "Fix export",
                })
              }
              return TestLLM.text(output, `member-${serial++}`)
            }
            if (req.tools.some((t) => t.name === TOOL)) {
              parentToolSets.push(req.tools.map((t) => t.name))
              return TestLLM.toolCall("team-call", TOOL, {})
            }
            return TestLLM.text("Team report received", `final-${serial++}`)
          })
          yield* sessions.prompt({ sessionID: parent.id, text: "Create two files and test the exports" })
          yield* sessions.wait(parent.id).pipe(Effect.timeout("90 seconds"))
          if (scenario === "outer-fallback") {
            for (let i = 0; i < 200; i++) {
              const current = yield* sessions.get(parent.id)
              const hist = yield* sessions.messages({ sessionID: parent.id, order: "asc" })
              if (
                current.outcome === "succeeded" &&
                hist.some(
                  (m) =>
                    m.type === "assistant" &&
                    m.content.some((p) => p.type === "tool" && p.name === TOOL && p.state.status === "completed"),
                )
              )
                break
              yield* Effect.sleep("100 millis")
            }
            yield* sessions.wait(parent.id).pipe(Effect.timeout("90 seconds"))
          }
          const history = yield* sessions.messages({ sessionID: parent.id, order: "asc" })

          const tool = history
            .flatMap((m) => (m.type === "assistant" ? m.content : []))
            .find((p) => p.type === "tool" && p.id === "team-call")
          expect(tool?.type).toBe("tool")
          if (tool?.type !== "tool" || tool.state.status !== "completed") throw new Error(JSON.stringify(tool))
          const result = tool.state.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n")
          if (scenario === "all-fallback") {
            expect(result).toContain('"status": "blocked"')
            expect(result).toContain("No eligible free OpenCode or authorized custom agents")
            expect(quotaCalls).toBeGreaterThan(0)
            expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "a.ts")).exists())).toBe(false)
            return
          }
          expect(result).toContain(mode === "plan" ? "verified-plan" : "verified-build")
          expect(parentToolSets.at(-1)?.sort()).toEqual(
            mode === "plan" ? [TOOL] : [TOOL, "edit", "write", "shell"].sort(),
          )
          if (scenario.includes("fallback")) {
            expect(quotaCalls).toBeGreaterThan(0)
            expect([...participants].sort()).toContain(scenario === "custom-fallback" ? ids[0] : "local-one")
            if (scenario !== "custom-fallback") expect([...participants]).toContain("local-two")
            if (scenario === "outer-fallback" || scenario === "lead-fallback")
              expect((yield* sessions.get(parent.id)).model?.providerID).toBe("fixture-local")
          } else expect([...participants].sort()).toEqual(expected)
          const a = yield* Effect.promise(() => Bun.file(path.join(tmp.path, "a.ts")).exists())
          const b = yield* Effect.promise(() => Bun.file(path.join(tmp.path, "b.ts")).exists())
          expect([a, b]).toEqual(mode === "plan" ? [false, false] : [true, true])
          if (mode === "build") {
            expect(result).toContain('"exitCode": 0')
            expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "a.ts")).text())).toBe(
              "export const value = 1\n",
            )
          }
        }),
      120_000,
    )
})
