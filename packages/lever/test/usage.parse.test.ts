/**
 * Each usage parser against the recorded payloads ported from Leverage (MIT; its Tests/StandIns/replies, recorded from
 * claude 2.1.340, codex 0.169/0.174, agy 1.5.27 and grok 1.0.106 with account details scrubbed), and Leverage's own
 * parser cases. Fixtures: test/fixtures/usage/<provider>/usage-*.json. OpenRouter's key endpoint replies are in
 * test/fixtures/openrouter, written from OpenRouter's API reference.
 */
import { describe, expect, test } from "bun:test"
import path from "node:path"
import * as agy from "../src/usage/agy.js"
import * as claude from "../src/usage/claude.js"
import * as codex from "../src/usage/codex.js"
import * as grok from "../src/usage/grok.js"
import { OpenRouterUsage } from "../src/usage/openrouter.js"
import { arrange, count, label, limitOf, optionalReset, parseIso, percent, tagged } from "../src/usage/parse.js"
import { keyData } from "./fixtures/openrouter/helpers.js"

type Fixture = { stdout?: string; stderr?: string; session?: Record<string, { result?: Record<string, unknown>; error?: Record<string, unknown> }> }
const fixture = (name: string): Promise<Fixture> => Bun.file(path.join(import.meta.dir, "fixtures/usage", `${name}.json`)).json()
const at = (iso: string) => Date.parse(iso)

describe("percent, timestamps, labels", () => {
  test("percent drops non-finite and negative values, rounds to 0.1 and caps at 100", () => {
    expect([0, 22.44, 22.46, 100, 145.7].map(percent)).toEqual([0, 22.4, 22.5, 100, 100])
    expect([-0.1, NaN, Infinity, -Infinity, "5", null, undefined].map(percent)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined])
  })

  test("RFC 3339 handles Z, fractions and offsets, and rejects impossible dates", () => {
    const base = at("2026-12-14T05:59:59Z")
    for (const same of ["2026-12-14T05:59:59+00:00", "2026-12-14T00:59:59-05:00", "2026-12-14T11:29:59+05:30", "2026-12-14T05:59:59+0000", "2026-12-14T00:59:59-0500"]) {
      expect(parseIso(same)).toBe(base)
    }
    expect(parseIso("2026-12-14T05:59:59.779977+00:00")).toBe(base + 779)
    expect(parseIso("2026-12-14T00:59:59.779977-05:00")).toBe(base + 779)
    expect(parseIso("2024-02-29T12:00:00Z")).toBeDefined()
    for (const bad of ["", "   ", "not-a-date", "2026-12-14", "2026-12-14T05:59:59", "2026-12-14T05:59:59.", "2026-12-14T25:00:00Z", "2026-12-14T05:59:59+25:00", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "0000-01-01T00:00:00Z"]) {
      expect(parseIso(bad)).toBeUndefined()
    }
  })

  test("a reset time may be absent, but one that is present and unreadable is not guessed", () => {
    expect(optionalReset(undefined)).toEqual({ at: undefined })
    expect(optionalReset(null)).toEqual({ at: undefined })
    expect(optionalReset("  ")).toEqual({ at: undefined })
    expect(optionalReset("2026-12-14T05:59:59Z")).toEqual({ at: at("2026-12-14T05:59:59Z") })
    expect(optionalReset("invalid")).toBeUndefined()
    expect(optionalReset(5)).toBeUndefined()
  })

  test("labels lose emails, key-shaped runs, ANSI and control characters, and stay within 80 characters", () => {
    expect(label("  person@example.invalid \n model ")).toBe("[email removed] model")
    expect(label(" \n\t ", "Week, per model")).toBe("Week, per model")
    expect(label("\u001b[31mSon\0net\u001b[0m")).toBe("Son net")
    expect(label("Model\u001b[31mxai-" + "Z".repeat(19) + "1")).toBe("Model[removed]")
    expect(label("sk-" + "Z".repeat(19) + "1 is mine")).toBe("[removed] is mine")
    expect(Array.from(label("a".repeat(30_000) + " tail")!)).toHaveLength(80)
    expect(label("", undefined)).toBeUndefined()
    const long = tagged("a".repeat(90), "Weekly", "Quota")
    expect(long.endsWith(" (Weekly)")).toBe(true)
    expect(Array.from(long).length).toBeLessThanOrEqual(80)
    expect(tagged("", "Weekly", "Quota")).toBe("Quota (Weekly)")
  })

  test("limits are ordered main windows, then spend, then per model, each keeping the CLI's order", () => {
    const rows = [
      limitOf("m1", "per_model", 1),
      limitOf("spend", "spend", 2),
      limitOf("five", "five_hour", 3),
      limitOf("m2", "per_model", 4),
      limitOf("week", "weekly", 5),
      limitOf("month", "monthly", 6),
    ]
    expect(arrange(rows).map((l) => l.label)).toEqual(["week", "five", "month", "spend", "m1", "m2"])
    expect(arrange(Array.from({ length: 40 }, (_, i) => limitOf(`m${i}`, "per_model", i)))).toHaveLength(32)
  })

  test("token counts read as 1.2M", () => {
    expect([950, 1500, 89_000, 1_234_567, 3_000_000_000].map(count)).toEqual(["950", "1.5K", "89K", "1.2M", "3B"])
  })
})

describe("claude get_usage", () => {
  test("stream with hook noise and another request's answer: limits[] wins over the classic fields", async () => {
    const reading = claude.parse((await fixture("claude/usage-get-usage")).stdout!)
    expect(reading.state).toBe("ok")
    expect(reading.limits).toEqual([
      { label: "Weekly", window: "weekly", percent: 99.6, resetsAt: at("2026-12-14T05:59:59.779Z") },
      { label: "5-hour session", window: "five_hour", percent: 22.4, resetsAt: at("2026-12-10T01:00:00Z") },
      { label: "Sonnet", window: "per_model", percent: 100, resetsAt: at("2026-12-14T05:59:59.780Z") },
    ])
    expect(reading.figures).toEqual([])
  })

  test("classic fields, overage clamped to 100, extra usage as spend", async () => {
    const reading = claude.parse((await fixture("claude/usage-extra-and-resets")).stdout!)
    expect(reading.limits.map((l) => [l.label, l.window, l.percent])).toEqual([
      ["Weekly", "weekly", 65.2],
      ["5-hour session", "five_hour", 100],
      ["Extra usage", "spend", 43.3],
      ["Opus", "per_model", 41.5],
    ])
    expect(reading.limits[2]!.resetsAt).toBeUndefined()
  })

  test("a bare payload, plan name, and a request id that is not ours", () => {
    const payload = JSON.stringify({ subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 112.4, resets_at: "2026-12-10T01:00:00+00:00" }, seven_day: { utilization: 54.36, resets_at: "2026-12-14T05:59:59+00:00" }, seven_day_sonnet: null, extra_usage: { is_enabled: true, utilization: 142 } } })
    const reading = claude.parse(payload)
    expect(reading.plan).toBe("Max")
    expect(reading.limits.map((l) => [l.label, l.percent])).toEqual([["Weekly", 54.4], ["5-hour session", 100], ["Extra usage", 100]])
    const other = '{"type":"control_response","response":{"request_id":"other","subtype":"success","response":{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":1}}}}}'
    expect(claude.parse(other).state).toBe("unavailable")
  })

  test("surface names, redaction, fallback label and the 32-row cap", () => {
    const limits = [
      { kind: "weekly_scoped", percent: 12, scope: { surface: { display_name: "Web owner@example.invalid" }, model: null } },
      { kind: "weekly_scoped", percent: 15, scope: null },
      ...Array.from({ length: 35 }, (_, i) => ({ kind: "weekly_scoped", percent: i, scope: { model: { display_name: `Model ${i}` } } })),
    ]
    const reading = claude.parse(JSON.stringify({ rate_limits_available: true, rate_limits: { limits } }))
    expect(reading.limits).toHaveLength(32)
    expect(reading.limits[0]!.label).toBe("Web [email removed]")
    expect(reading.limits[1]!.label).toBe("Weekly, per model")
  })

  test("not available, unrecognised, and signed-out answers", async () => {
    expect(claude.parse((await fixture("claude/usage-unavailable")).stdout!).state).toBe("unavailable")
    expect(claude.parse((await fixture("claude/usage-unrecognized-result")).stdout!).state).toBe("unavailable")
    const signedOut = claude.parse((await fixture("claude/usage-signed-out")).stdout!)
    expect(signedOut.state).toBe("signed_out")
    expect(signedOut.detail).toContain("nothing is signed in")
    const other = claude.parse('{"type":"control_response","response":{"request_id":"u1","subtype":"error","error":"Timeout"}}')
    expect(other.state).toBe("unavailable")
    expect(other.detail).toContain("Timeout")
    expect(claude.parse("").state).toBe("unavailable")
  })
})

describe("codex app-server", () => {
  const parseSession = async (name: string) => {
    const { session = {} } = await fixture(`codex/${name}`)
    const account = session["account/read"]?.result?.account
    return codex.parse(session["account/rateLimits/read"]?.result, session["account/usage/read"]?.result, account as Record<string, unknown> | undefined)
  }
  const tokens = [
    { label: "Lifetime tokens", value: "1.2M" },
    { label: "Peak daily tokens", value: "89K" },
  ]
  const five = { label: "5-hour session", window: "five_hour" as const, percent: 30, resetsAt: 1767243600_000 }
  const week = { label: "Weekly", window: "weekly" as const, percent: 12, resetsAt: 1767830400_000 }

  test("both windows with the token summary", async () => {
    const reading = await parseSession("usage-both-windows")
    expect(reading.state).toBe("ok")
    expect(reading.limits).toEqual([week, five])
    expect(reading.figures).toEqual(tokens)
  })

  test("per-model buckets follow the main windows, one row per window", async () => {
    const reading = await parseSession("usage-per-model")
    expect(reading.limits).toEqual([
      week,
      five,
      { label: "codex-spark (5h)", window: "per_model", percent: 12.4, resetsAt: 1767243600_000 },
      { label: "codex-spark (Weekly)", window: "per_model", percent: 45.6, resetsAt: 1767830400_000 },
    ])
  })

  test("a window of unknown length, one over 100 percent, and a malformed timestamp are each dropped; a null timestamp is kept", async () => {
    expect((await parseSession("usage-unknown-window")).limits).toEqual([week])
    expect((await parseSession("usage-percent-out-of-range")).limits).toEqual([week])
    expect((await parseSession("usage-one-window")).limits).toEqual([week])
    expect((await parseSession("usage-invalid-reset-time")).limits).toEqual([{ label: "Weekly", window: "weekly", percent: 12 }])
  })

  test("the summary failing to read leaves the rate limits; a wrong-shaped summary is unavailable", async () => {
    const reading = await parseSession("usage-rate-limits-only")
    expect(reading.state).toBe("ok")
    expect(reading.limits).toEqual([week, five])
    expect(reading.figures).toEqual([])
    expect((await parseSession("usage-invalid-shape")).state).toBe("unavailable")
    expect((await parseSession("usage-rpc-error")).state).toBe("unavailable")
  })

  test("plan and email come from a ChatGPT account only", () => {
    const limits = { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 1 } } }
    expect(codex.parse(limits, undefined, { type: "chatgpt", planType: "plus", email: "a@example.com" })).toMatchObject({ plan: "Plus", accountEmail: "a@example.com" })
    const apiKey = codex.parse(limits, undefined, { type: "apiKey", email: "a@example.com" })
    expect(apiKey.plan).toBeUndefined()
    expect(apiKey.accountEmail).toBeUndefined()
  })

  test("bucket naming, clamping, the primary bucket skipped, and the 32-row cap", () => {
    const rateLimits = {
      rateLimits: { limitId: "codex", primary: { windowDurationMins: 300, usedPercent: 20, resetsAt: 1767243600 }, secondary: { windowDurationMins: 10080, usedPercent: 10, resetsAt: 1767830400 } },
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { windowDurationMins: 300, usedPercent: 99 } },
        bucket_a: { limitName: "Codex Spark", primary: { windowDurationMins: 300, usedPercent: 115.4 } },
        bucket_b: { normalModelSlug: "gpt-5-mini", primary: { windowDurationMins: 300, usedPercent: 12.34 }, secondary: { windowDurationMins: 10080, usedPercent: 45.67 } },
        bucket_c: { primary: { windowDurationMins: 300, usedPercent: 5 } },
        dup: { limitId: "codex", primary: { windowDurationMins: 300, usedPercent: 99 } },
      },
    }
    const reading = codex.parse(rateLimits, undefined)
    expect(reading.limits.map((l) => [l.label, l.window, l.percent])).toEqual([
      ["Weekly", "weekly", 10],
      ["5-hour session", "five_hour", 20],
      ["Codex Spark", "per_model", 100],
      ["gpt-5-mini (5h)", "per_model", 12.3],
      ["gpt-5-mini (Weekly)", "per_model", 45.7],
      ["bucket_c", "per_model", 5],
    ])
    expect(codex.parse(rateLimits, {})).toEqual(reading)
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m_${String(i).padStart(2, "0")}`, { limitName: `Model ${i}`, primary: { windowDurationMins: 300, usedPercent: 10 } }]))
    expect(codex.parse({ rateLimits: {}, rateLimitsByLimitId: many }, undefined).limits).toHaveLength(32)
  })

  test("no rateLimits object is unavailable", () => {
    expect(codex.parse({}, undefined).state).toBe("unavailable")
    expect(codex.parse(undefined, undefined).state).toBe("unavailable")
  })
})

describe("agy usage --json", () => {
  test("Gemini group by window, other groups as tagged per-model rows, used = 1 - remaining", async () => {
    const reading = agy.parse((await fixture("agy/usage-ok")).stdout!)
    expect(reading.state).toBe("ok")
    expect(reading.limits).toEqual([
      { label: "Weekly", window: "weekly", percent: 81, resetsAt: at("2026-12-15T02:59:42Z") },
      { label: "5-hour session", window: "five_hour", percent: 17.7, resetsAt: at("2026-12-10T00:56:38Z") },
      { label: "Claude & GPT (Weekly)", window: "per_model", percent: 0 },
      { label: "Claude & GPT (5h)", window: "per_model", percent: 0 },
    ])
  })

  test("disabled buckets are skipped and top-level groups are read", async () => {
    expect(agy.parse((await fixture("agy/usage-disabled-bucket")).stdout!).limits).toEqual([{ label: "Weekly", window: "weekly", percent: 50 }])
  })

  test("invalid fractions, malformed reset times and a sole group", () => {
    const json = JSON.stringify({
      status: "SUCCESS",
      groups: [
        {
          name: "Default Quota",
          buckets: [
            { id: "weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.25, reset_time: "" },
            { id: "disabled", name: "Disabled", window: "5h", disabled: true, remaining_fraction: 0.5 },
            { id: "neg", name: "Negative", window: "5h", remaining_fraction: -0.1 },
            { id: "over", name: "Over", window: "5h", remaining_fraction: 1.1 },
            { id: "bad-date", name: "Bad Date", window: "5h", remaining_fraction: 0.5, reset_time: "invalid" },
            { id: "extra", name: "Pro", window: "model", remaining_fraction: 0.6 },
          ],
        },
      ],
    })
    expect(agy.parse(json).limits).toEqual([
      { label: "Weekly", window: "weekly", percent: 75 },
      { label: "Pro", window: "per_model", percent: 40 },
    ])
  })

  test("signed out, errored and empty answers", async () => {
    expect(agy.isSignedOutText((await fixture("agy/usage-signed-out")).stderr!)).toBe(true)
    expect(agy.parse("Please sign in to view account usage\n").state).toBe("signed_out")
    expect(agy.parse('{"status":"ERROR","error":"Please sign in to view account usage"}').state).toBe("signed_out")
    expect(agy.parse('{"status":"ERROR","error":"quota service down"}').state).toBe("unavailable")
    expect(agy.parse((await fixture("agy/usage-unavailable")).stdout!).state).toBe("unavailable")
    expect(agy.parse("").state).toBe("unavailable")
    expect(agy.parse("<html>").state).toBe("unavailable")
  })
})

describe("grok billing", () => {
  const billing = async (name: string) => grok.parse((await fixture(`grok/${name}`)).session!["_x.ai/billing"]!)

  test("a free tier with a reset time and no percentage shows the plan, not a made-up 0%", async () => {
    const reading = await billing("usage-ok")
    expect(reading.state).toBe("ok")
    expect(reading.limits).toEqual([])
    expect(reading.figures).toEqual([])
    expect(reading.plan).toBe("<scrubbed>") // the fixture scrubbed the tier name
  })

  test("monthly credit percent, on-demand spend as a share of its cap, prepaid balance in dollars", async () => {
    const reading = await billing("usage-credit-and-spend")
    expect(reading.limits).toEqual([
      { label: "Monthly", window: "monthly", percent: 34.6, resetsAt: at("2027-01-01T00:00:00Z") },
      { label: "On-demand spend", window: "spend", percent: 25, resetsAt: at("2027-01-01T00:00:00Z") },
    ])
    expect(reading.figures).toEqual([{ label: "Credits remaining", value: "$12.50" }])
  })

  test("weekly period, clamping, the reset time falling back to billingPeriodEnd", () => {
    const reading = grok.parse({ result: { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "not-a-date" }, billingPeriodEnd: "2026-12-14T10:30:34.740197+00:00", creditUsagePercent: 112.4 }, subscription_tier: "SuperGrok" } })
    expect(reading.limits).toEqual([{ label: "Weekly", window: "weekly", percent: 100, resetsAt: at("2026-12-14T10:30:34.740Z") }])
    expect(reading.plan).toBe("SuperGrok")
  })

  test("-32000 and authentication messages mean signed out; other errors and bad values do not", async () => {
    expect((await billing("usage-signed-out")).state).toBe("signed_out")
    expect(grok.parse({ error: { code: -32603, message: "Authentication required for billing" } }).state).toBe("signed_out")
    expect(grok.parse({ error: { code: -32601, message: "Method not found" } }).state).toBe("unavailable")
    expect(grok.parse({ config: { creditUsagePercent: -5, onDemandCap: { val: 0 }, prepaidBalance: { val: 0 } } }).state).toBe("unavailable")
    expect(grok.parse({}).state).toBe("unavailable")
  })
})

describe("openrouter key", () => {
  test("a limit that never resets is a spend limit: the share used of it, credits used and remaining", async () => {
    const reading = OpenRouterUsage.parse(await keyData("key-limited"))
    expect(reading).toEqual({
      state: "ok",
      plan: undefined,
      limits: [{ label: "Credit limit", window: "spend", percent: 12.5 }],
      figures: [
        { label: "Credits used", value: "$12.50" },
        { label: "Credits remaining", value: "$87.50" },
      ],
    })
    // OpenRouter's `label` is the key's masked prefix; it is never shown.
    expect(JSON.stringify(reading)).not.toContain("sk-or")
  })

  test("no limit of its own: credits used only", async () => {
    expect(OpenRouterUsage.parse(await keyData("key-unlimited"))).toEqual({ state: "ok", plan: undefined, limits: [], figures: [{ label: "Credits used", value: "$12.50" }] })
  })

  test("an account that never bought credits is on the free tier", async () => {
    expect(OpenRouterUsage.parse(await keyData("key-free-tier"))).toMatchObject({ state: "ok", plan: "Free tier", limits: [], figures: [{ label: "Credits used", value: "$0.00" }] })
  })

  test("a daily limit resets when its key_limit budget says, never when another budget does", async () => {
    const data = await keyData("key-daily-limit")
    expect(OpenRouterUsage.parse(data).limits).toEqual([{ label: "Daily credit limit", window: "other", percent: 35, resetsAt: at("2026-12-20T00:00:00Z") }])
    expect(OpenRouterUsage.parse(data).figures).toEqual([
      { label: "Credits used", value: "$41.20" },
      { label: "Credits remaining", value: "$3.25" },
    ])
    // Without a key_limit budget, or with an unreadable reset, there is no reset time rather than a guessed one.
    const workspaceOnly = { ...data, effective_budget: null, budgets: [{ scope: "workspace", resets_at: "2027-01-01T00:00:00Z" }] }
    expect(OpenRouterUsage.parse(workspaceOnly).limits).toEqual([{ label: "Daily credit limit", window: "other", percent: 35 }])
    const unreadable = { ...data, effective_budget: { scope: "key_limit", resets_at: "tomorrow" }, budgets: [] }
    expect(OpenRouterUsage.parse(unreadable).limits[0]).not.toHaveProperty("resetsAt")
  })

  test("weekly and monthly limits are those windows; one OpenRouter has not documented keeps its name", async () => {
    const data = await keyData("key-limited")
    const windowOf = (reset: string) => OpenRouterUsage.parse({ ...data, limit_reset: reset }).limits.map((l) => [l.label, l.window])
    expect(windowOf("weekly")).toEqual([["Weekly credit limit", "weekly"]])
    expect(windowOf("monthly")).toEqual([["Monthly credit limit", "monthly"]])
    expect(windowOf("yearly")).toEqual([["Credit limit (yearly)", "other"]])
  })

  test("a zero or missing limit, or a remainder that is not a number, is no limit; an overdrawn one is full", async () => {
    const data = await keyData("key-limited")
    expect(OpenRouterUsage.parse({ ...data, limit: 0, limit_remaining: 0 }).limits).toEqual([])
    expect(OpenRouterUsage.parse({ ...data, limit_remaining: null }).limits).toEqual([])
    expect(OpenRouterUsage.parse({ ...data, limit_remaining: -2 })).toMatchObject({
      limits: [{ percent: 100 }],
      figures: [{ label: "Credits used", value: "$12.50" }, { label: "Credits remaining", value: "$0.00" }],
    })
    expect(OpenRouterUsage.parse({}).state).toBe("unavailable")
  })
})
