// The connectors and credentials the server knows, shared by the board's card form and the
// Credentials page. Neither call takes a directory: they are about the machine, not a project.
// A load that fails keeps what was already shown and records why.

// What "Add credential" offers, in the order the page lists it. A login runs a provider's own CLI
// (Google's is Antigravity, `agy`); an API token is a metered key. `label` names the tool or provider.
const LOGIN_CHOICES = Object.freeze([
    Object.freeze({ provider: "anthropic", kind: "subscription", label: "Claude Code" }),
    Object.freeze({ provider: "openai", kind: "subscription", label: "Codex" }),
    Object.freeze({ provider: "google", kind: "subscription", label: "Antigravity" }),
    Object.freeze({ provider: "xai", kind: "subscription", label: "Grok Build" }),
]);
const TOKEN_CHOICES = Object.freeze([
    Object.freeze({ provider: "anthropic", kind: "api_key", label: "Anthropic" }),
    Object.freeze({ provider: "openai", kind: "api_key", label: "OpenAI" }),
    Object.freeze({ provider: "google", kind: "api_key", label: "Gemini" }),
    Object.freeze({ provider: "xai", kind: "api_key", label: "xAI" }),
    Object.freeze({ provider: "openrouter", kind: "api_key", label: "OpenRouter" }),
]);

function create(env) {
    const { rpc, changed } = env;

    function slot(name, key) {
        return { name, key, tag: "idle", list: [], message: "", attempt: 0 };
    }
    const connectors = slot("connectors.list", "connectors");
    const credentials = slot("credentials.list", "credentials");

    async function load(s) {
        const attempt = s.attempt + 1;
        s.attempt = attempt;
        if (s.tag !== "ready") {
            s.tag = "loading";
            s.message = "";
            changed.Fire();
        }
        const res = await rpc.call(s.name, {});
        if (s.attempt !== attempt) {
            return;
        }
        if (res.ok && Array.isArray(res.data[s.key])) {
            s.tag = "ready";
            s.list = res.data[s.key];
            s.message = "";
        } else if (res.ok) {
            s.tag = s.list.length > 0 ? "ready" : "error";
            s.message = "The server's answer was not what Lever expects.";
        } else {
            s.tag = res.unavailable ? "unavailable" : s.list.length > 0 ? "ready" : "error";
            s.message = res.message;
        }
        changed.Fire();
    }

    /** Installed connectors, OpenCode first, then in the server's order. `keep` stays listed even if missing. */
    function agentChoices(keep) {
        const all = connectors.list;
        const picked = all.filter((c) => c.installed || c.id === keep);
        const first = picked.filter((c) => c.id === "opencode");
        const rest = picked.filter((c) => c.id !== "opencode");
        return first.concat(rest);
    }

    function connector(id) {
        return connectors.list.find((c) => c.id === id) || null;
    }

    /** The connector that runs a credential of this provider and kind (google: Antigravity for a login, Gemini CLI for a key). */
    function connectorFor(provider, kind) {
        const found = connectors.list.find((c) => c.provider === provider && Array.isArray(c.kinds) && c.kinds.includes(kind));
        return found || null;
    }

    /** Credentials this connector can run under: same provider, and a kind the connector supports. */
    function credentialsFor(connectorId) {
        const info = connector(connectorId);
        if (info == null || info.provider == null) {
            return [];
        }
        const kinds = Array.isArray(info.kinds) ? info.kinds : [];
        return credentials.list.filter((c) => c.provider === info.provider && kinds.includes(c.kind));
    }

    return {
        connectors,
        credentials,
        loadConnectors: () => load(connectors),
        loadCredentials: () => load(credentials),
        agentChoices,
        connector,
        connectorFor,
        credentialsFor,
    };
}

module.exports = { create, LOGIN_CHOICES, TOKEN_CHOICES };
