import { test, expect } from "bun:test"
import { Agent, Model, Provider } from "@opencode/plugin/effect"
import { Money } from "@opencode/schema/money"
import { classify, discover, distinct, unavailableMessage } from "./availability.js"

const model = (provider: string, id: string, price = 0) => ({
  ...Model.Info.default(Provider.ID.make(provider), Model.ID.make(id)),
  enabled: true,
  status: "active" as const,
  cost: [
    {
      input: Money.USDPerMillionTokens.make(price),
      output: Money.USDPerMillionTokens.make(price),
      cache: { read: Money.USDPerMillionTokens.make(0), write: Money.USDPerMillionTokens.make(0) },
    },
  ],
})
const agent = (id: string, m: Model.Info) => ({
  ...Agent.Info.default(Agent.ID.make(id)),
  mode: "subagent" as const,
  model: Model.Ref.make({ providerID: m.providerID, id: m.id }),
})
const a = model("opencode", "free-a"),
  b = model("opencode", "free-b"),
  c = model("local", "local-c"),
  d = model("subscription", "sub-d", 1)
const agents = [agent("my-local", c), agent("my-credit", d)]
test("discovers configured custom free agents alongside all free OpenCode models", () => {
  const team = discover([a, b, c, d], agents, [])
  expect(team.map((p) => p.id)).toEqual(["free-a", "free-b", "agent:my-local"])
  expect(distinct(team)).toBe(3)
})
test("nonzero or unknown price requires explicit credit authorization", () => {
  expect(discover([a, b, c, d], agents, ["my-credit"]).map((p) => p.id)).toContain("agent:my-credit")
  const unknown = { ...c, cost: [] }
  expect(discover([a, b, unknown], [agent("my-local", unknown)], []).map((p) => p.id)).not.toContain("agent:my-local")
})
test("shared free-provider quota skips all sibling models and keeps eligible custom agents", () => {
  const issue = classify({ status: 429, type: "provider.free-limit", retryAfterMs: 4200000 }, a, 100)!
  expect(issue.key).toBe("opencode:free")
  const paused = { [issue.key]: issue.value }
  const fallback = discover([a, b, c, d], agents, ["my-credit"], paused, 101)
  expect(fallback.map((p) => p.id)).toEqual(["agent:my-local", "agent:my-credit"])
  expect(distinct(fallback)).toBe(2)
  expect(discover([a, b, c, d], agents, ["my-credit"], paused, issue.value.until + 1)).toHaveLength(4)
})
test("custom-agent credit exhaustion leaves free models and no paid fallback", () => {
  const issue = classify({ status: 402, message: "Insufficient credits" }, d, 100)!
  const team = discover([a, b, c, d], agents, ["my-credit"], { [issue.key]: issue.value }, 101)
  expect(team.map((p) => p.id)).toEqual(["free-a", "free-b", "agent:my-local"])
})
test("all groups exhausted gives clear no-upgrade message; workspace budget cannot be bypassed", () => {
  const f = classify({ status: 429, type: "provider.free-limit" }, a, 0)!
  const l = classify({ status: 429, type: "provider.rate-limit" }, c, 0)!
  const v = classify({ status: 402 }, d, 0)!
  const blocked = discover(
    [a, b, c, d],
    agents,
    ["my-credit"],
    { [f.key]: f.value, [l.key]: l.value, [v.key]: v.value },
    1,
  )
  expect(blocked).toEqual([])
  expect(unavailableMessage(blocked)).toContain("No upgrade or purchase was attempted")
  const workspace = classify({ status: 429, message: "Workspace usage limit reached." }, a, 0)!
  expect(discover([a, b, c, d], agents, [], { [workspace.key]: workspace.value }, 1)).toEqual([])
})
test("custom duplicate roles remain separate but do not count as distinct model identities", () => {
  const team = discover([a], [agent("one", a), agent("two", a)], [])
  expect(team.map((p) => p.id)).toEqual(["agent:one", "agent:two"])
  expect(distinct(team)).toBe(1)
  expect(unavailableMessage(team)).toContain("Independent team review requires two")
})
