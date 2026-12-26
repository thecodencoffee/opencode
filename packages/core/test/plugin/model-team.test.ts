import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ModelTeam } from "@opencode/core/plugin/model-team/coordinator"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Money } from "@opencode/schema/money"

const roster = ["one", "two", "three"]
const plan: ModelTeam.Plan = {
  summary: "Add two independent files and verify integration",
  tasks: [
    { id: "a", title: "Add A", files: ["a.ts"], dependsOn: [], acceptance: "A exports one" },
    { id: "b", title: "Add B", files: ["b.ts"], dependsOn: [], acceptance: "B exports two" },
    { id: "c", title: "Integrate", files: ["c.ts"], dependsOn: ["a", "b"], acceptance: "Both exports work" },
  ],
  tests: ["bun test"],
}
const json = JSON.stringify
const ok = json({
  approved: true,
  issues: [],
  evidence: ["Verified the exact assigned file and acceptance criterion."],
})
const proposal = json({
  proposal: "Independent plan",
  evidence: ["src/index.ts:1 defines the current entry point"],
  concerns: [],
})
const patch = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+export const value = 1\n*** End Patch`
function harness(
  options: {
    reject?: boolean
    unavailable?: boolean
    testFail?: boolean
    badPatch?: boolean
    plan?: ModelTeam.Plan
    firstReviewReject?: boolean
  } = {},
) {
  const calls: { model: string; stage: ModelTeam.Stage; prompt: string }[] = []
  const applied: string[] = []
  const tests: string[] = []
  let concurrent = 0
  let peak = 0
  let first = true
  const ops: ModelTeam.Operations = {
    consult: (model, stage, prompt) =>
      Effect.gen(function* () {
        calls.push({ model, stage, prompt })
        concurrent++
        peak = Math.max(peak, concurrent)
        yield* Effect.sleep("5 millis")
        concurrent--
        if (options.unavailable && model === "two") return yield* new ModelTeam.Failure({ message: "429" })
        if (stage === "proposal" || stage === "revision") return proposal
        if (stage === "synthesis") return json(options.plan ?? plan)
        if (stage === "plan-review" && options.reject)
          return json({
            approved: false,
            issues: ["Broken dependency"],
            evidence: ["Dependency graph does not match the source."],
          })
        if (stage === "implementation") {
          const id = /Your assigned task only:\{"id":"([abc])"/.exec(prompt)?.[1]
          return json({ patch: patch(options.badPatch ? "unrelated.ts" : `${id}.ts`), summary: "Implementation" })
        }
        if (stage === "patch-review" && options.firstReviewReject && first) {
          first = false
          return json({
            approved: false,
            issues: ["Fix the export"],
            evidence: ["The specified export needs revision."],
          })
        }
        return ok
      }),
    apply: (task) =>
      Effect.sync(() => {
        applied.push(task.id)
      }),
    test: (command) =>
      Effect.sync(() => {
        tests.push(command)
        return { command, exitCode: options.testFail ? 1 : 0, output: "real test fixture output" }
      }),
    progress: () => Effect.void,
  }
  return { ops, calls, applied, tests, peak: () => peak }
}
const execute = (mode: "plan" | "build", h: ReturnType<typeof harness>, members = roster) =>
  Effect.runPromise(ModelTeam.run({ request: "Add the files", models: members, mode }, h.ops))

describe("coordinated free model workflow", () => {
  test("filters unknown cost, paid, disabled, deprecated and third-party models", () => {
    const zero = Money.USDPerMillionTokens.make(0)
    const paid = Money.USDPerMillionTokens.make(1)
    const item = {
      ...Model.Info.default(Provider.ID.make("opencode"), Model.ID.make("good")),
      status: "active" as const,
      enabled: true,
      cost: [{ input: zero, output: zero, cache: { read: zero, write: zero } }],
    }
    const second = { ...item, id: Model.ID.make("second") }
    expect(ModelTeam.picker([item])).toBeUndefined()
    const selection = ModelTeam.picker([item, second])!
    expect(selection.name).toBe("Multi-Model")
    expect(ModelTeam.eligible(selection)).toBe(false)
    expect(ModelTeam.picker([item, selection])).toBeUndefined()
    expect(
      ModelTeam.roster([
        item,
        item,
        { ...item, id: Model.ID.make("unknown"), cost: [] },
        {
          ...item,
          id: Model.ID.make("paid"),
          cost: [{ input: zero, output: paid, cache: { read: zero, write: zero } }],
        },
        { ...item, id: Model.ID.make("disabled"), enabled: false },
        { ...item, id: Model.ID.make("old"), status: "deprecated" },
        { ...item, providerID: Provider.ID.make("other") },
      ]).map((m) => String(m.id)),
    ).toEqual(["good"])
  })
  test("every model participates in at least three proposal/review rounds and Plan never writes", async () => {
    const h = harness()
    const r = await execute("plan", h)
    expect(r.status).toBe("verified-plan")
    expect(r.rounds).toBe(3)
    expect(h.applied).toEqual([])
    expect(h.tests).toEqual([])
    for (const model of roster) {
      expect(h.calls.filter((c) => c.model === model && ["proposal", "revision"].includes(c.stage))).toHaveLength(3)
      expect(h.calls.filter((c) => c.model === model && c.stage === "plan-review")).toHaveLength(3)
    }
    expect(h.peak()).toBeGreaterThan(1)
    expect(h.peak()).toBeLessThanOrEqual(ModelTeam.CONCURRENCY)
  })
  test("parallel Build assigns distinct authors, cross-reviews and integrates in dependency order", async () => {
    const h = harness({ firstReviewReject: true })
    const r = await execute("build", h)
    expect(r.status).toBe("verified-build")
    expect(h.applied).toEqual(["a", "b", "c"])
    expect(h.tests).toEqual(["bun test"])
    expect(r.reviews.map((v) => v.author)).toEqual(roster)
    expect(h.peak()).toBeLessThanOrEqual(ModelTeam.CONCURRENCY)
    for (const review of r.reviews) expect(review.reviewers).not.toContain(review.author)
    expect(h.calls.filter((c) => c.stage === "implementation").length).toBeGreaterThan(3)
    expect(h.calls.filter((c) => c.stage === "integration-review")).toHaveLength(3)
  })
  test("persistent objections prevent all writes", async () => {
    const h = harness({ reject: true })
    const r = await execute("build", h)
    expect(r.status).toBe("blocked")
    expect(r.rounds).toBe(ModelTeam.MAX_ROUNDS)
    expect(h.applied).toEqual([])
  })
  test("missing model fails closed rather than claiming full participation", async () => {
    const h = harness({ unavailable: true })
    const r = await execute("build", h)
    expect(r.status).toBe("blocked")
    expect(r.reason).toContain("two")
    expect(h.applied).toEqual([])
  })
  test("blind approvals without evidence cannot verify a plan", async () => {
    const h = harness()
    const ops = {
      ...h.ops,
      consult: (model: string, stage: ModelTeam.Stage, prompt: string) =>
        stage === "plan-review"
          ? Effect.succeed(json({ approved: true, issues: [], evidence: [] }))
          : h.ops.consult(model, stage, prompt),
    }
    const report = await Effect.runPromise(
      ModelTeam.run({ request: "Add the files", models: roster, mode: "build" }, ops),
    )
    expect(report.status).toBe("blocked")
    expect(h.applied).toEqual([])
  })
  test("one model cannot self-review", async () => {
    const h = harness()
    expect((await execute("plan", h, ["one"])).status).toBe("blocked")
    expect(h.calls).toEqual([])
  })
  test("out of scope patch never reaches editor", async () => {
    const h = harness({ badPatch: true })
    expect((await execute("build", h)).status).toBe("blocked")
    expect(h.applied).toEqual([])
  })
  test("failed actual test blocks verified build", async () => {
    const h = harness({ testFail: true })
    const r = await execute("build", h)
    expect(r.status).toBe("blocked")
    expect(r.tests[0]?.exitCode).toBe(1)
    expect(h.calls.filter((c) => c.stage === "integration-review")).toHaveLength(0)
  })
  test("rejects cycles, duplicate paths, environment overrides and command injection", () => {
    expect(
      ModelTeam.validate({
        ...plan,
        tasks: [
          { ...plan.tasks[0]!, dependsOn: ["b"] },
          { ...plan.tasks[1]!, dependsOn: ["a"] },
        ],
      }),
    ).toContain("cycle")
    expect(ModelTeam.validate({ ...plan, tasks: [plan.tasks[0]!, { ...plan.tasks[1]!, files: ["A.ts"] }] })).toContain(
      "overlapping",
    )
    expect(ModelTeam.validatePatch(plan.tasks[0]!, patch("../a.ts"))).toContain("outside")
    expect(
      ModelTeam.validatePatch(
        plan.tasks[0]!,
        patch("a.ts").replace("*** Begin Patch", "*** Begin Patch\n*** Environment ID: remote"),
      ),
    ).toContain("environment")
    expect(ModelTeam.validTest("bun test; rm -rf .")).toBe(false)
    expect(ModelTeam.validTest("bun test packages/core/test")).toBe(true)
  })
})
