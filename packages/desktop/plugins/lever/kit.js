// Shared labels, text styles and small view helpers for the board and the credentials page.
// Everything here is pure: it builds nodes from its arguments and reads no state.

const ui = require("@opencode/ui");

const CONNECTOR_LABELS = Object.freeze({
    opencode: "OpenCode",
    "claude-code": "Claude Code",
    codex: "Codex",
    gemini: "Gemini CLI",
    antigravity: "Antigravity",
    grok: "Grok Build",
});

const PROVIDER_LABELS = Object.freeze({
    anthropic: "Anthropic (Claude)",
    openai: "OpenAI (Codex)",
    google: "Google (Gemini, Antigravity)",
    xai: "xAI (Grok)",
    openrouter: "OpenRouter (OpenCode)",
});

// The short names that head a provider's group on the Credentials page.
const KIND_LABELS = Object.freeze({ subscription: "Subscription", api_key: "API key" });

const T = Object.freeze({
    title: Object.freeze({ size: 15, weight: "medium", lineHeight: 20, color: "text-strong" }),
    heading: Object.freeze({ size: 13, weight: "medium", lineHeight: 18, color: "text-strong" }),
    body: Object.freeze({ size: 13, lineHeight: 19, color: "text-base", wrap: true }),
    weak: Object.freeze({ size: 12, lineHeight: 17, color: "text-weak", wrap: true }),
    faint: Object.freeze({ size: 11, lineHeight: 15, color: "text-weaker" }),
    mono: Object.freeze({ size: 12, lineHeight: 17, color: "text-base", mono: true, wrap: true }),
    label: Object.freeze({ size: 11, weight: "medium", lineHeight: 15, color: "text-weak" }),
});

function connectorLabel(id) {
    return CONNECTOR_LABELS[id] || String(id);
}

/** A one-line "Claude Code · work account" for a card's agent choice. */
function agentLabel(agent, credentials) {
    if (agent == null) {
        return "";
    }
    let text = connectorLabel(agent.connector);
    if (agent.credentialId) {
        const found = (credentials || []).find((c) => c.id === agent.credentialId);
        // An OpenCode card's credential is an OpenRouter key: say so, since OpenCode alone names no provider.
        const name = found ? found.label : "credential";
        text += ` · ${agent.connector === "opencode" && found && !/openrouter/i.test(name) ? `OpenRouter ${name}` : name}`;
    }
    return text;
}

function clock(I18n, ms) {
    if (typeof ms !== "number") {
        return "";
    }
    return I18n.Date(ms, "monthDayTime");
}

/** An inline error or notice that never takes the dialog down. `onDismiss` adds a close button. */
function banner(key, message, tone, onDismiss) {
    const danger = tone !== "info";
    return ui.row(
        {
            key,
            w: "full",
            gap: 8,
            align: "center",
            px: 12,
            py: 8,
            radius: 6,
            fill: danger ? "status-danger-bg" : "status-info-bg",
        },
        [
            ui.text(message, {
                size: 12,
                lineHeight: 17,
                color: danger ? "status-danger-strong" : "text-base",
                wrap: true,
                selectable: true,
                grow: 1,
                shrink: true,
                minW: 0,
            }),
            onDismiss
                ? ui.iconButton({ key: `${key}-x`, icon: "close", label: "Dismiss", size: "small", onPress: onDismiss })
                : null,
        ]
    );
}

function field(label, control, hint) {
    return ui.col({ w: "full", gap: 4 }, [
        ui.text(label, T.label),
        control,
        hint ? ui.text(hint, T.faint) : null,
    ]);
}

function runVariant(state) {
    if (state === "running") {
        return "accent";
    }
    if (state === "succeeded") {
        return "success";
    }
    if (state === "failed") {
        return "danger";
    }
    return "neutral";
}

module.exports = {
    CONNECTOR_LABELS,
    PROVIDER_LABELS,
    KIND_LABELS,
    T,
    connectorLabel,
    agentLabel,
    clock,
    banner,
    field,
    runVariant,
};
