/**
 * One entry per provider: which CLI answers for it, which variable pins its config dir, which variable carries a
 * key, and every inherited variable that could make the CLI answer as somebody else.
 *
 * Measured on macOS against claude 2.1.325, codex-cli 0.169.0, gemini 0.68.0 and grok 1.0.106, always with an
 * empty temp config dir and, where a key was needed, the fake key `sk-lever-fake-not-a-key`. The scrub lists start
 * from measurements on older CLI versions; additions are marked with how they were found.
 */
import type { Provider } from "../contract.js"

export const STATUS_TIMEOUT_MS = 15_000
export const PROBE_TIMEOUT_MS = 30_000
export const PROBE_PROMPT = "Reply with the single word OK."

export const GOOGLE_SUBSCRIPTION_ENDED =
  "Google ended Gemini CLI subscriptions for individuals on 2026-06-18 (Gemini Code Assist for individuals, " +
  "Google AI Pro and Ultra alike), so a signed-in Gemini CLI fails every request. Add a Gemini API key " +
  "credential instead; keys from https://aistudio.google.com/apikey are billed per token."

export type Engine = {
  bin: string
  /** The variable that relocates the CLI's whole config/credential store. Always pinned. */
  configDirVar: string
  /** Where that variable points when unset, relative to the home dir. A credential must never be pinned there. */
  defaultDirs: string[]
  apiKeyVar: string
  /** Anthropic only: a `claude setup-token` token stored on a subscription. */
  tokenVar?: string
  /** Absent: this provider has no subscription sign-in Lever can use. */
  login?: string[]
  status?: string[]
  probe: string[]
  scrub: string[]
}

export const engines: Record<Provider, Engine> = {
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
