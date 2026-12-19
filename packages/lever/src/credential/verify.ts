/**
 * Did a credential's login land, and does it still work? Two bounded stages: the CLI's own status command (15s),
 * then, only if that passes, one live prompt (30s). API keys skip the first stage: no CLI has a status command that
 * says anything about a key.
 *
 * No verdict ever comes from an exit code. Measured: `claude -p` wraps a missing or refused login in a result with
 * `subtype: "success"` (exit 1 on 2.1.325; exit 0 on 2.1.212), `grok models` exits 0 while saying it is not
 * authenticated, `gemini` exits 41 (no auth) or 144 (bad key) with empty stdout, `agy login --status` exits 0 for a
 * Gemini API key it was handed instead of a sign-in. Every branch reads the payload.
 *
 * An OpenRouter key runs no CLI: OpenRouter's key endpoint answers for it directly (`verifyOpenRouterKey`).
 */
import path from "node:path"
import { Option, Schema } from "effect"
import type { CredentialKind, Provider, SpawnEnv, VerifyReason } from "../contract.js"
import { OpenRouterKey } from "../openrouter/key.js"
import { engineFor, PROBE_TIMEOUT_MS, STATUS_TIMEOUT_MS } from "./engines.js"
import { keychainItemPresent, type CommandResult, type CommandRunner } from "./system.js"

export type Verdict = { ok: true; detail: string } | { ok: false; reason: VerifyReason; detail: string }

export type VerifyInput = {
  provider: Provider
  kind: CredentialKind
  dir: string
  env: SpawnEnv
  /** Lever itself put this credential's `claude setup-token` token into the environment. */
  tokenSupplied: boolean
  run: CommandRunner
  macos: boolean
}

export async function verifyCredential(input: VerifyInput): Promise<Verdict> {
  const engine = engineFor(input.provider, input.kind)
  const exec = (args: string[], timeoutMs: number) => input.run([engine.bin, ...args], { env: input.env, cwd: input.dir, timeoutMs })
  if (input.kind === "api_key") return judgeProbe(input, await exec(engine.probe, PROBE_TIMEOUT_MS), false)
  if (!engine.status) return fail("unsupported", `\`${engine.bin}\` has no sign-in status Lever can read`)

  const status = await exec(engine.status, STATUS_TIMEOUT_MS)
  if (status.missing) return fail("unavailable", notFound(engine.bin))
  if (status.timedOut) return fail("unavailable", `\`${engine.bin} ${engine.status.join(" ")}\` timed out after ${STATUS_TIMEOUT_MS / 1000}s`)
  const gate = await checkStatus(input, status)
  if ("reason" in gate) return gate
  return judgeProbe(input, await exec(engine.probe, PROBE_TIMEOUT_MS), gate.statusDecides)
}

/**
 * One request is both the status and the live check: OpenRouter's key endpoint (see openrouter/key.ts). Only a
 * refusal of the key (401/403) is a verdict against it; offline, a timeout, a 429 or a 5xx is "could not tell".
 */
export async function verifyOpenRouterKey(
  key: string | undefined,
  options: { readonly baseURL?: string; readonly timeoutMs?: number } = {},
): Promise<Verdict> {
  if (!key) return fail("not_logged_in", "no key is stored for this credential; set its OpenRouter key first")
  const answer = await OpenRouterKey.read(key, { baseURL: options.baseURL, timeoutMs: options.timeoutMs ?? STATUS_TIMEOUT_MS })
  if (answer.type === "ok") return { ok: true, detail: "OpenRouter accepted the key" }
  if (answer.type === "refused") return fail("auth_failed", `OpenRouter refused this key (HTTP ${answer.status})`)
  return fail("unavailable", answer.detail)
}

/** Best effort, read from the credential's own dir only, so it can never name another account. Never prints a token. */
export async function accountEmail(provider: Provider, dir: string) {
  if (provider === "anthropic") {
    const account = (await readObject(path.join(dir, ".claude.json")))?.oauthAccount
    return isObject(account) ? nonEmpty(account.emailAddress) : undefined
  }
  if (provider === "openai") {
    // The email is a claim in the id_token JWT. Only the payload segment is decoded; the signature is irrelevant here.
    const tokens = (await readObject(path.join(dir, "auth.json")))?.tokens
    const idToken = isObject(tokens) ? tokens.id_token : undefined
    if (typeof idToken !== "string") return undefined
    return nonEmpty(decodeObject(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"))?.email)
  }
  return undefined
}

// ─── Stage 1: the CLI's own status command ──────────────────────────────────────────────────────────────────────────

type Gate = { statusDecides: boolean } | Extract<Verdict, { ok: false }>

async function checkStatus(input: VerifyInput, status: CommandResult): Promise<Gate> {
  const text = combined(status)
  if (input.provider === "anthropic") return checkClaudeStatus(input, status)
  if (input.provider === "openai") {
    // A pure read of $CODEX_HOME/auth.json: it says "Logged in" for a file of fake tokens. A trustworthy no and
    // only a hopeful yes, so the probe decides.
    if (/not logged in/i.test(text)) return fail("not_logged_in", "nothing is signed in to this CODEX_HOME yet; run the login command first")
    if (/api key configured/i.test(text)) return fail("wrong_auth", "this CODEX_HOME holds an API key login, not a ChatGPT subscription")
    if (/logged in/i.test(text)) return { statusDecides: false }
    return fail("unavailable", `could not read \`codex login status\`: ${excerpt(status)}`)
  }
  if (input.provider === "google") return checkAgyStatus(status, text)
  // xai. `grok models` names its auth source and then lists models, cached ones included when signed out, so the
  // sentence is the verdict and the list is not. Even "logged in with" is only a hint; the probe decides.
  if (/not authenticated|not signed in/i.test(text)) return fail("not_logged_in", "nothing is signed in to this GROK_HOME yet; run the login command first")
  if (/using XAI_API_KEY|own API key|deployment key/i.test(text)) return fail("wrong_auth", "grok is using an API key, not this credential's own login")
  if (/logged in with/i.test(text)) return { statusDecides: false }
  return fail("unavailable", `could not read the authentication line of \`grok models\`: ${excerpt(status)}`)
}

/**
 * `claude auth status` answers for the whole process, not for the config dir: an empty dir reports loggedIn:true
 * under an inherited API key, OAuth token, Bedrock/Vertex flag or apiKeyHelper. So it is a whitelist of one, and
 * anything unrecognised (including methods Anthropic adds later) fails closed.
 */
async function checkClaudeStatus(input: VerifyInput, status: CommandResult): Promise<Gate> {
  const parsed = lastObject(status.stdout)
  // Prose instead of JSON is never a verdict, not even when it reads like "logged out".
  if (!parsed || !("loggedIn" in parsed)) return fail("unavailable", `could not read \`claude auth status\`: ${excerpt(status)}`)
  if (parsed.loggedIn !== true) {
    // A locked keychain and a dir nobody ever used print the same bytes here.
    if (await loginPresentButUnreadable(input)) return fail("unavailable", LOCKED_KEYCHAIN)
    return fail("not_logged_in", `nothing is signed in to this config dir yet (auth method: ${String(parsed.authMethod ?? "none")}); run the login command first`)
  }
  const method = String(parsed.authMethod ?? "")
  // A setup-token reports "oauth_token" and status validates nothing under one (a fake token reads loggedIn:true),
  // so it passes only when Lever supplied it, and the probe decides.
  if (input.tokenSupplied && method === "oauth_token") return { statusDecides: false }
  if (method !== "claude.ai") return fail("wrong_auth", wrongAuthDetail(parsed))
  const apiProvider = String(parsed.apiProvider ?? "")
  if (apiProvider !== "" && apiProvider !== "firstParty") return fail("wrong_auth", `this config dir is pointed at ${apiProvider}, not a Claude subscription`)
  // "claude.ai" is derived from OAuth credentials stored for this very dir, which is real evidence.
  return { statusDecides: !input.tokenSupplied }
}

function wrongAuthDetail(parsed: Json) {
  const method = String(parsed.authMethod ?? "")
  const source = typeof parsed.apiKeySource === "string" ? ` from ${parsed.apiKeySource}` : ""
  const what =
    method === "third_party"
      ? `a third-party provider (${String(parsed.apiProvider ?? "unknown")})`
      : method === "api_key_helper"
        ? "an apiKeyHelper"
        : method === "oauth_token"
          ? "a long-lived OAuth token that Lever did not supply"
          : method === "api_key"
            ? `an API key${source}`
            : `auth method "${method || "unknown"}"`
  return `the CLI is authenticating with ${what}, not a subscription signed in to this credential's config dir`
}

/**
 * `agy login --status` reads this HOME's own file token store, so its "not signed in" is a definite no (measured on
 * 1.6.1: "Error: not signed in; run 'agy login' to sign in", exit 1, nothing written). It also answers for whatever
 * auth mode is selected (measured: an AGY_ADC_AUTH switches it to gcloud's ADC; settings.json `modelProvider:
 * "gemini"` to a Gemini API key, "Signed in via Gemini API key (GEMINI_API_KEY).", exit 0). What it prints for a
 * Google sign-in was never seen (no account was signed in to measure), so any other exit 0 is only a hope and the
 * probe decides.
 */
function checkAgyStatus(status: CommandResult, text: string): Gate {
  // Where agy prints these was not observed; if a status line carries one, it says more than "not signed in" does.
  if (AGY_REFUSED.test(text)) return fail("auth_failed", `Google signed this account in but refused it Antigravity: ${excerpt(status)}`)
  if (/not signed in|not logged in/i.test(text)) return fail("not_logged_in", "nothing is signed in to this credential's Antigravity folder yet; run the login command first")
  if (/AGY_ADC_AUTH|application default credentials/i.test(text)) return fail("wrong_auth", "agy is using Application Default Credentials (AGY_ADC_AUTH), not this credential's Google sign-in")
  if (/gemini api key|modelProvider/i.test(text)) return fail("wrong_auth", `this credential's agy settings select a Gemini API key, not a Google sign-in: ${excerpt(status)}`)
  if (status.exitCode === 0) return { statusDecides: false }
  return fail("unavailable", `could not read \`agy login --status\`: ${excerpt(status)}`)
}

// ─── The locked keychain ────────────────────────────────────────────────────────────────────────────────────────────
//
// The macOS login keychain is unlocked per session. In a background session (launchd, ssh) metadata reads work but
// secret reads fail, and `claude` reports that exactly like a dir nobody ever signed in to. Believing it would expire
// a working subscription, so two witnesses that need no secret are asked first. Both err towards "a login exists":
// a false yes costs a re-verify, a false no costs the user their login.

const LOCKED_KEYCHAIN =
  "a login exists for this config dir but the CLI could not read it, most likely because the macOS login keychain " +
  "is locked for this process (Lever is running outside your desktop session). The credential was left as it was. " +
  "To fix it, run `claude setup-token` and paste the token into this credential so no keychain is needed, or verify " +
  "from a Lever running in your logged-in desktop session."

async function loginPresentButUnreadable(input: VerifyInput) {
  // .claude.json gets oauthAccount only after a successful token exchange (once the parent-session variables that
  // forge it are scrubbed; see engines.ts).
  const account = (await readObject(path.join(input.dir, ".claude.json")))?.oauthAccount
  if (isObject(account) && nonEmpty(account.emailAddress)) return true
  if (!input.macos) return false
  return (await keychainItemPresent(input.dir, input.run)) !== false
}

// ─── Stage 2: one live prompt ───────────────────────────────────────────────────────────────────────────────────────

const AUTH_FAILURE =
  /not logged in|not signed in|not authenticated|run \/login|unauthori[sz]ed|\b40[13]\b|invalid[ _]api[ _]key|incorrect api key|api key not valid|api_key_invalid|authentication|no credentials|expired|re-?login|sign in again|could not be refreshed/i
const AGY_REFUSED = /personal plans are (not allowed|disabled)|doesn't have access to antigravity|enterprise license is required|not available for enterprise sso/i
/** What `claude` prints when it could not READ a credential, as opposed to the server refusing one. */
const LOCAL_LOGIN_FAILURE = /not logged in|run \/login|no credentials/i

async function judgeProbe(input: VerifyInput, live: CommandResult, statusDecides: boolean): Promise<Verdict> {
  if (live.missing) return fail("unavailable", notFound(engineFor(input.provider, input.kind).bin))
  if (probeOk(input, live)) return { ok: true, detail: "the CLI answered a live prompt" }
  if (live.timedOut) {
    const note = `the live check timed out after ${PROBE_TIMEOUT_MS / 1000}s`
    return statusDecides ? { ok: true, detail: `signed in; ${note}` } : fail("unavailable", note)
  }
  const text = combined(live)
  const said = excerpt(live)
  const refused = await refusal(input, live, text, said)
  if (refused) return refused
  // Offline, rate limited, a provider outage: none of these say anything about the login.
  const note = `the live check was inconclusive: ${said}`
  return statusDecides ? { ok: true, detail: `signed in; ${note}` } : fail("unavailable", note)
}

function probeOk(input: VerifyInput, live: CommandResult) {
  const provider = input.provider
  if (provider === "anthropic") return lastObject(live.stdout)?.is_error === false
  if (provider === "openai") {
    // `codex exec --json`: a turn either completes or fails; transient "Reconnecting..." errors precede both.
    const events = lines(live.stdout)
    return events.some((e) => e.type === "turn.completed") && !events.some((e) => e.type === "turn.failed")
  }
  const payload = lastObject(live.stdout)
  // agy's `--output-format json` says SUCCESS or ERROR in `status` and answers in `response` (Leverage's reading).
  if (provider === "google" && input.kind === "subscription") return payload?.status === "SUCCESS" && typeof payload.response === "string"
  // gemini `-o json` answers with `response`; grok's `--output-format json` with `text` (its bundled headless docs).
  if (provider === "google") return typeof payload?.response === "string" && payload.error === undefined
  return payload !== undefined && payload.type !== "error" && nonEmpty(payload.text) !== undefined
}

/** Why the probe failed, when the output says so. `undefined` means it does not. */
async function refusal(input: VerifyInput, live: CommandResult, text: string, said: string): Promise<Verdict | undefined> {
  if (input.provider === "anthropic") {
    // Measured on 2.1.325: a refused token prints "Not logged in · Please run /login" too, but with
    // api_error_status 401. A status code means the credential was sent; its absence means it was never read.
    const httpStatus = lastObject(live.stdout)?.api_error_status
    if (httpStatus === 401 || httpStatus === 403) return fail("auth_failed", `Anthropic rejected this credential (HTTP ${httpStatus}): ${said}`)
    if (LOCAL_LOGIN_FAILURE.test(text)) {
      if (input.kind === "subscription" && (await loginPresentButUnreadable(input))) return fail("unavailable", LOCKED_KEYCHAIN)
      return fail("not_logged_in", `the CLI found no credential to send: ${said}`)
    }
  }
  // Measured on 0.169.0: with no usable credential codex still calls the API, unauthenticated.
  if (input.provider === "openai" && /missing bearer or basic authentication/i.test(text)) return fail("not_logged_in", `no credential reached OpenAI: ${said}`)
  if (input.provider === "google" && input.kind === "subscription") {
    // Leverage's diagnostics, each in agy 1.6.1's own strings: a Google account that signed in but may not use Antigravity.
    if (AGY_REFUSED.test(text)) return fail("auth_failed", `Google signed this account in but refused it Antigravity: ${said}`)
    // Measured on 1.6.1: with no usable login, `-p` prints "Authentication required. Please visit the URL to log in:",
    // waits 60s for a browser sign-in nobody sees (--print-timeout does not shorten it), then fails. Leverage reads
    // "authentication required" as signed out. The wait outlasts the probe's 30s, so this needs a slower answer.
    if (/authentication required/i.test(text)) return fail("not_logged_in", "agy found no usable sign-in in this credential's folder and asked for a new one; run the login command again")
  }
  if (input.provider === "google" && input.kind === "api_key") {
    if (/please set an auth method/i.test(text)) return fail("not_logged_in", `no key reached the CLI: ${said}`)
    if (/IneligibleTierError|no longer supported for Gemini Code Assist/i.test(text)) return fail("wrong_auth", `the CLI used a Google account login instead of this key: ${said}`)
  }
  // Measured on grok 1.0.106: a refused XAI_API_KEY ends in "Not signed in" (the 400 is only in debug logs), while
  // an unreachable network hangs until the timeout. So "Not signed in" here is a refusal, which this matches.
  if (AUTH_FAILURE.test(text)) return fail("auth_failed", `the provider rejected this credential: ${said}`)
  return undefined
}

// ─── Output parsing ─────────────────────────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const decodeObject = (text: string) => Option.getOrUndefined(decodeJson(text.trim()))
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const nonEmpty = (value: unknown) => (typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined)
const combined = (result: CommandResult) => `${result.stdout}\n${result.stderr}`
const lines = (text: string) => text.split("\n").flatMap((line) => Option.toArray(decodeJson(line.trim())))
const readObject = (file: string) => Bun.file(file).text().then(decodeObject, () => undefined)

/** The last JSON object in a CLI's output: a whole pretty-printed document, a trailing pretty block, or JSONL. */
function lastObject(text: string) {
  const trimmed = text.trim()
  const candidates = [trimmed, trimmed.slice(trimmed.lastIndexOf("\n{") + 1), ...trimmed.split("\n").reverse()]
  for (const candidate of candidates) {
    const parsed = decodeObject(candidate)
    if (parsed) return parsed
  }
  return undefined
}

/** What the CLI would have told the user, in one line. */
function excerpt(result: CommandResult) {
  const payload = lastObject(result.stdout) ?? lastObject(result.stderr)
  const nested = isObject(payload?.error) ? payload.error.message : undefined
  const fromJson = [payload?.result, payload?.message, payload?.error, nested].map(nonEmpty).find((value) => value !== undefined)
  const fromText = combined(result)
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => /[A-Za-z]/.test(line) && !/^[[\]{},]+$/.test(line))
  return (fromJson ?? fromText ?? `no output (exit ${result.exitCode})`).slice(0, 300)
}

function notFound(bin: string) {
  return `could not find the \`${bin}\` executable on PATH or in ~/.local/bin, ~/.grok/bin, ~/.bun/bin, /opt/homebrew/bin, /usr/local/bin or ~/.npm-global/bin`
}

function fail(reason: VerifyReason, detail: string) {
  return { ok: false as const, reason, detail }
}
