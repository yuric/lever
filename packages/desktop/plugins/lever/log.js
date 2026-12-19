// Turns a run's normalized entries (`RunEntry[]`) into the rows the card's log shows.
// Pure and called when entries change, not from a render.

const MAX_ROWS = 300;

/**
 * Rows, oldest first:
 *   { kind: "text" | "thinking" | "error", text }
 *   { kind: "tool", id?, name, status, input?, output? }   one row per tool id, updated in place
 *   { kind: "result", ok, summary? }
 *   { kind: "usage", text }                                the latest usage only
 *   { kind: "raw", key, lines: [{ stream, line }] }        consecutive unparsed lines, collapsed
 */
function build(entries) {
    const rows = [];
    const tools = new Map();
    let usage = null;
    for (const entry of entries) {
        const event = entry.event;
        if (event == null) {
            continue;
        }
        switch (event.type) {
            case "text":
            case "thinking":
                if (event.text !== "") {
                    rows.push({ kind: event.type, text: event.text });
                }
                break;
            case "error":
                rows.push({ kind: "error", text: event.message });
                break;
            case "tool": {
                const prior = event.id != null ? tools.get(event.id) : undefined;
                if (prior) {
                    prior.status = event.status;
                    if (event.input != null) {
                        prior.input = event.input;
                    }
                    if (event.output != null) {
                        prior.output = event.output;
                    }
                } else {
                    const row = {
                        kind: "tool",
                        id: event.id,
                        name: event.name,
                        status: event.status,
                        input: event.input,
                        output: event.output,
                    };
                    rows.push(row);
                    if (event.id != null) {
                        tools.set(event.id, row);
                    }
                }
                break;
            }
            case "result":
                rows.push({ kind: "result", ok: event.ok, summary: event.summary });
                break;
            case "usage":
                usage = event;
                break;
            case "raw": {
                const last = rows[rows.length - 1];
                const item = { stream: event.stream, line: event.line };
                if (last && last.kind === "raw") {
                    last.lines.push(item);
                } else {
                    rows.push({ kind: "raw", key: `raw-${entry.seq}`, lines: [item] });
                }
                break;
            }
            default:
                // "session" carries the CLI's own id; nothing to show.
                break;
        }
    }
    if (usage != null) {
        const parts = [];
        if (typeof usage.inputTokens === "number") {
            parts.push(`${usage.inputTokens} in`);
        }
        if (typeof usage.outputTokens === "number") {
            parts.push(`${usage.outputTokens} out`);
        }
        if (typeof usage.costUsd === "number") {
            parts.push(`$${usage.costUsd.toFixed(4)}`);
        }
        if (parts.length > 0) {
            rows.push({ kind: "usage", text: parts.join(" · ") });
        }
    }
    return rows.length > MAX_ROWS ? rows.slice(rows.length - MAX_ROWS) : rows;
}

module.exports = { build, MAX_ROWS };
