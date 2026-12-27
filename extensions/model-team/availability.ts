import type { Agent, Model } from "@opencode/plugin/effect"

export type Participant = { id: string; model: Model.Info; config?: Agent.Info; creditBacked: boolean }
export type Cooldown = { until: number; reason: string }
export type Cooldowns = Record<string, Cooldown>
export type ProviderIssue = { status?: number; type?: string; message?: string; retryAfterMs?: number }
export const modelKey = (model: Pick<Model.Ref, "providerID" | "id">) => model.providerID + "/" + model.id
export const freeCost = (m: Model.Info) =>
  m.cost.length > 0 && m.cost.every((c) => c.input === 0 && c.output === 0 && c.cache.read === 0 && c.cache.write === 0)
export const chat = (m: Model.Info) =>
  m.enabled &&
  m.status !== "deprecated" &&
  (m.type === undefined || m.type === "chat") &&
  m.capabilities.tools &&
  m.capabilities.input.includes("text") &&
  m.capabilities.output.includes("text")
export const freeOpenCode = (m: Model.Info) => m.providerID === "opencode" && freeCost(m) && chat(m)
export const group = (m: Model.Info) =>
  (m.providerID === "opencode" || m.canonical === "opencode") && freeCost(m)
    ? "opencode:free"
    : (m.canonical ?? m.providerID) + ":configured"
const excluded = new Set([
  "build",
  "plan",
  "explore",
  "general",
  "compaction",
  "title",
  "summary",
  "task",
  "shell",
  "image",
  "video",
])
export function configured(a: Agent.Info) {
  return (
    Boolean(a.model) &&
    !a.hidden &&
    !excluded.has(a.id) &&
    !a.id.startsWith("model-team-") &&
    (a.mode === "subagent" || a.mode === "primary" || a.mode === "all")
  )
}
// A catalog entry is not evidence of money/credit availability. Paid or unknown-price
// custom agents require explicit, per-agent opt-in for existing authorized credits.
export function discover(
  models: readonly Model.Info[],
  agents: readonly Agent.Info[],
  creditBackedAgents: readonly string[],
  cooldowns: Cooldowns = {},
  now = Date.now(),
) {
  const live =
    (cooldowns["workspace:blocked"]?.until ?? 0) > now
      ? []
      : models.filter(
          (m) => chat(m) && !((cooldowns[group(m)]?.until ?? 0) > now) && !((cooldowns[modelKey(m)]?.until ?? 0) > now),
        )
  const eligible: Participant[] = []
  const represented = new Set<string>()
  for (const agent of agents.filter(configured)) {
    const m = live.find((v) => v.providerID === agent.model?.providerID && v.id === agent.model?.id)
    if (!m || (!freeCost(m) && !creditBackedAgents.includes(agent.id))) continue
    eligible.push({ id: "agent:" + agent.id, model: m, config: agent, creditBacked: !freeCost(m) })
    represented.add(modelKey(m))
  }
  for (const m of live.filter(freeOpenCode))
    if (!represented.has(modelKey(m))) {
      eligible.push({ id: m.id, model: m, creditBacked: false })
      represented.add(modelKey(m))
    }
  // Prefer free/non-billable models for coordination; custom roles can still participate.
  return eligible.sort(
    (a, b) =>
      Number(a.creditBacked) - Number(b.creditBacked) ||
      Number(!freeOpenCode(a.model)) - Number(!freeOpenCode(b.model)),
  )
}
export const distinct = (participants: readonly Participant[]) =>
  new Set(participants.map((p) => modelKey(p.model))).size
export function classify(
  error: ProviderIssue | undefined,
  model: Model.Info,
  now = Date.now(),
): { key: string; value: Cooldown } | undefined {
  if (!error) return
  const status = error.status
  const type = String(error.type ?? "").toLowerCase()
  const msg = String(error.message ?? "").toLowerCase()
  if (/workspace.*(?:budget|usage|spend)|budget.*workspace/.test(msg) || type.includes("workspace-budget")) {
    return {
      key: "workspace:blocked",
      value: {
        until: now + Math.max(60_000, error.retryAfterMs ?? 60 * 60_000),
        reason: "Workspace usage limit reached.",
      },
    }
  }
  const quota =
    status === 429 ||
    status === 402 ||
    /free-limit|quota|insufficient.?quota|rate.?limit|credit|billing/.test(type) ||
    /free usage limit|insufficient (?:credit|quota)|quota exceeded|subscribe to|payment required|rate limit/.test(msg)
  const auth = status === 401 || status === 403 || /authorization|authentication/.test(type)
  const missing = status === 404 || /model.?unavailable|model.?not.?found/.test(type)
  const transient =
    (status !== undefined && status >= 500) ||
    status === 408 ||
    /network|connection|timeout|provider.unavailable/.test(type)
  if (!quota && !auth && !missing && !transient) return
  // Never rotate models/providers inside the same known shared limit group.
  const key = missing ? modelKey(model) : group(model)
  const wait = Math.max(
    60_000,
    typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
      ? error.retryAfterMs
      : quota
        ? 15 * 60_000
        : transient
          ? 2 * 60_000
          : 60 * 60_000,
  )
  return {
    key,
    value: {
      until: now + wait,
      reason: quota
        ? "Provider quota or rate limit reached."
        : auth
          ? "Provider authorization required."
          : transient
            ? "Provider temporarily unavailable."
            : "Model unavailable.",
    },
  }
}
export function unavailableMessage(participants: readonly Participant[]) {
  return distinct(participants) === 0
    ? "Model Team is unavailable. No eligible free OpenCode or authorized custom agents are currently available. Check provider quota or connect an eligible custom agent. No upgrade or purchase was attempted."
    : "Only one distinct model is currently available. Independent team review requires two. Use ordinary single-agent mode or wait for another eligible agent. No purchase was attempted."
}
