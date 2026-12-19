/**
 * One entry per provider and kind: which CLI answers for it, which variable pins its config dir, which variable
 * carries a key, and every inherited variable that could make the CLI answer as somebody else.
 *
 * Measured on macOS against claude 2.1.325, codex-cli 0.169.0, gemini 0.68.0, grok 1.0.106 and agy 1.6.1, always
 * with an empty temp config dir and, where a key was needed, the fake key `sk-lever-fake-not-a-key`. The scrub lists
 * start from measurements on older CLI versions; additions are marked with how they were found. Antigravity's
 * isolation follows Leverage's measured handling of agy. Adapted from Leverage (MIT).
 */
import { LeverError, type CredentialKind, type Provider } from "../contract.js"

export const STATUS_TIMEOUT_MS = 15_000
export const PROBE_TIMEOUT_MS = 30_000
export const PROBE_PROMPT = "Reply with the single word OK."

export type Engine = {
  bin: string
  /** The variable that relocates the CLI's whole config/credential store. Always pinned. */
  configDirVar: string
  /** Where that variable points when unset, relative to the home dir. A credential must never be pinned there. */
  defaultDirs: string[]
  apiKeyVar: string
  /** Anthropic only: a `claude setup-token` token stored on a subscription. */
  tokenVar?: string
  /** Set wherever the CLI runs as the credential, the login command the user pastes included. */
  setEnv?: Record<string, string>
  /** Set on runs and verify only, never on the login command: the user's own sign-in needs their browser. */
  runEnv?: Record<string, string>
  /** Absent: this engine runs API keys only. */
  login?: string[]
  status?: string[]
  probe: string[]
  scrub: string[]
}

/** The providers that run an official CLI. OpenRouter is retired (see Provider in contract.ts) and runs none. */
export type CliProvider = Exclude<Provider, "openrouter">

/** What a retired OpenRouter credential answers to everything but list, get, rename and remove. */
export const RETIRED = "OpenRouter now uses the key connected in OpenCode's Settings → Providers; remove this saved key"

/** The engine a credential runs on: a google subscription signs in through Antigravity, a google key runs Gemini CLI. */
export function engineFor(provider: Provider, kind: CredentialKind) {
  if (provider === "openrouter") throw new LeverError("invalid", RETIRED)
  return provider === "google" && kind === "subscription" ? antigravity : engines[provider]
}

export const engines: Record<CliProvider, Engine> = {
  anthropic: {
    bin: "claude",
    configDirVar: "CLAUDE_CONFIG_DIR",
    defaultDirs: [".claude"],
    apiKeyVar: "ANTHROPIC_API_KEY",
    tokenVar: "CLAUDE_CODE_OAUTH_TOKEN",
    // `claude auth login` is the subcommand; `--claudeai` pins the subscription flow, the only one verify accepts.
    login: ["auth", "login", "--claudeai"],
    status: ["auth", "status"],
    probe: ["-p", PROBE_PROMPT, "--output-format", "json"],
    scrub: [
      // Measured on older versions: each makes an empty config dir report loggedIn:true, or (CLAUDE_SECURESTORAGE_CONFIG_DIR)
      // overrides the keychain namespace so every credential collapses into one item.
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      // Measured on 2.1.325: with these three inherited (a parent Claude Code session exports them), `claude auth
      // status` writes the PARENT's oauthAccount into an empty dir's .claude.json. That forges the "a login
      // completed here" witness verify relies on and puts another account's email on the credential.
      "CLAUDE_CODE_USER_EMAIL",
      "CLAUDE_CODE_ACCOUNT_UUID",
      "CLAUDE_CODE_ORGANIZATION_UUID",
      // Read from 2.1.325's own tables of provider-selection, endpoint and credential variables (not each measured
      // separately): every one routes the run to another provider or endpoint, or authenticates it as someone else.
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_GATEWAY",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
      "ANTHROPIC_AWS_API_KEY",
      "AWS_BEARER_TOKEN_BEDROCK",
      "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
      "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
      "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
      "CLAUDE_CODE_HOST_CREDS_FILE",
      "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
      "CLAUDE_CODE_SESSIONS_OAUTH_TOKEN",
    ],
  },
  openai: {
    bin: "codex",
    configDirVar: "CODEX_HOME",
    defaultDirs: [".codex"],
    // Measured on 0.169.0 with a fresh CODEX_HOME: `codex exec` sends CODEX_API_KEY ("401 Incorrect API key
    // provided: sk-lever***-key") but ignores OPENAI_API_KEY ("401 Missing bearer or basic authentication").
    // CODEX_API_KEY also outranks an auth.json already in CODEX_HOME, whether that holds an API key or a ChatGPT
    // login: the request carried the env key in both cases. So an inherited one must never reach a subscription.
    apiKeyVar: "CODEX_API_KEY",
    login: ["login"],
    status: ["login", "status"],
    probe: ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--json", PROBE_PROMPT],
    scrub: [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      // Measured on 0.169.0: an inherited CODEX_ACCESS_TOKEN replaces auth.json for `codex login status`.
      "CODEX_ACCESS_TOKEN",
      // Not measured: the bundle reads it next to api.openai.com; it would send our login to another endpoint.
      "OPENAI_BASE_URL",
    ],
  },
  google: {
    // API keys only. Google ended Gemini CLI subscriptions for individuals on 2026-06-18 (Gemini Code Assist for
    // individuals, Google AI Pro and Ultra alike); a google subscription runs `agy` instead (antigravity below).
    bin: "gemini",
    // GEMINI_CLI_HOME replaces the home dir itself; the config lives in $GEMINI_CLI_HOME/.gemini (0.68.0 names that
    // path in its "Please set an Auth method" error). Pinning it is what makes a key work at all: measured on older versions,
    // an auth type selected in settings.json outranks GEMINI_API_KEY, and a personal ~/.gemini selects the dead
    // oauth-personal path.
    configDirVar: "GEMINI_CLI_HOME",
    defaultDirs: ["", ".gemini"],
    apiKeyVar: "GEMINI_API_KEY",
    // `--skip-trust`: the CLI refuses an untrusted folder with empty stdout. Errors go to stderr as JSON.
    probe: ["--skip-trust", "-o", "json", "-p", PROBE_PROMPT],
    scrub: [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GENAI_USE_GCA",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_GEMINI_BASE_URL",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUD_SHELL",
      "GEMINI_CLI_USE_COMPUTE_ADC",
      "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
    ],
  },
  xai: {
    bin: "grok",
    // GROK_HOME is the credential root itself (auth.json sits directly in it). Grok's bundled docs rank an active
    // session token above XAI_API_KEY, which is why API-key credentials get their own empty GROK_HOME too.
    configDirVar: "GROK_HOME",
    defaultDirs: [".grok"],
    apiKeyVar: "XAI_API_KEY",
    login: ["login", "--oauth"],
    status: ["models"],
    probe: ["-p", PROBE_PROMPT, "--output-format", "json", "--no-subagents", "--disable-web-search"],
    scrub: [
      "XAI_API_KEY",
      "GROK_CODE_XAI_API_KEY",
      "GROK_AUTH",
      "GROK_AUTH_PATH",
      "GROK_DEPLOYMENT_KEY",
      "GROK_AUTH_PROVIDER_COMMAND",
      "GROK_AUTH_PROVIDER_LABEL",
      "GROK_OIDC_ISSUER",
      "GROK_OIDC_CLIENT_ID",
      "GROK_OIDC_SCOPES",
      "GROK_OIDC_AUDIENCE",
      "GROK_CLI_CHAT_PROXY_BASE_URL",
    ],
  },
}

/**
 * Google's Antigravity CLI, for google subscriptions. agy has no config-dir variable: it keeps everything under
 * $HOME/.gemini (`config/` and `antigravity-cli/`), so HOME itself is pinned to the credential's dir. Measured on
 * 1.6.1 with an empty HOME: nothing was written outside it, and XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME and
 * XDG_STATE_HOME pointed elsewhere stayed empty (Leverage measured the same on 1.5.28). Neither the user's own home
 * nor ~/.gemini may ever be pinned: that is where their personal Antigravity login lives.
 */
export const antigravity: Engine = {
  bin: "agy",
  configDirVar: "HOME",
  defaultDirs: ["", ".gemini"],
  // agy reads it in its own API-key mode (measured below). Lever never sets it here: google keys run Gemini CLI.
  apiKeyVar: "GEMINI_API_KEY",
  // Measured on 1.6.1: agy logs "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set".
  // Leverage records the file under <HOME>/.gemini/antigravity-cli, and the macOS Keychain as where it goes without
  // the flag: a store per user, not per HOME, so not this credential's alone.
  setEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
  // As Leverage does for its background agy reads, so nothing a run starts opens a sign-in page. Measured on 1.6.1:
  // a signed-out `-p` did not call $BROWSER itself; it printed the sign-in URL and waited 60s for a pasted code.
  runEnv: { BROWSER: "false" },
  login: ["login"],
  // "Check current authentication status and exit (0 if signed in, 1 otherwise)", per `agy login --help`.
  status: ["login", "--status"],
  // `--print=` keeps the prompt bound to the flag. JSON is one object: status, response, error (as Leverage reads it).
  probe: [`--print=${PROBE_PROMPT}`, "--output-format", "json"],
  scrub: [
    // Measured on 1.6.1: with GEMINI_API_KEY set and settings `modelProvider: "gemini"`, `agy login --status` says
    // "Signed in via Gemini API key (GEMINI_API_KEY)." and a run goes to GOOGLE_GEMINI_BASE_URL with that key.
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    // Measured on 1.6.1: an inherited AGY_ADC_AUTH switches `agy login --status` to gcloud's Application Default
    // Credentials ("... run 'gcloud auth application-default login' or unset AGY_ADC_AUTH"), another identity.
    "AGY_ADC_AUTH",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUDSDK_CONFIG",
    // Read from 1.6.1's own strings (not each measured): sign-in, endpoint and model-gateway overrides.
    "AGY_CDE_SEAMLESS_AUTH",
    "AGY_CDE_ENTERPRISE_AUTH",
    "AGY_CLI_TOKEN_SEEDED",
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_HEADERS",
    "AGY_LLM_GATEWAY_PROXY_URL",
    "CLOUD_CODE_URL",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_GENAI_USE_ENTERPRISE",
    // Read from 1.6.1's bundled docs: an agy session gives its agent's shell these, so a Lever started from inside
    // one would hand the parent's language server, CSRF token and conversation to this credential's runs.
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_PROJECT_ID",
    "ANTIGRAVITY_PLUGIN_CLI_TOKEN",
  ],
}

/**
 * Pinning HOME also moves every other tool's config for the agent's own commands (git commit, npm, cargo, gh,
 * docker in the card's worktree). Each of these points back at where the tool looks under the real home: Leverage's
 * list (its agy harness `account_home_passthrough`). GIT_CONFIG_GLOBAL is chosen separately: it names one file.
 */
export const HOME_PASSTHROUGH: Record<string, string> = {
  CARGO_HOME: ".cargo",
  RUSTUP_HOME: ".rustup",
  GOPATH: "go",
  NPM_CONFIG_USERCONFIG: ".npmrc",
  DOCKER_CONFIG: ".docker",
  XDG_CACHE_HOME: ".cache",
}
