// What a credential's usage reading looks like on the Credentials page: the limit table (label, bar,
// percent, reset time), the figure tiles, the status dot and the status lines.
// Adapted from Leverage (MIT): UsageMetricTableView.swift, CredentialRow.swift.
// Everything here is pure: it builds nodes and words from a `CredentialUsage` (`packages/lever/src/contract.ts`)
// and the clock it is given, and reads no state. Only what the provider reported is shown; nothing is estimated.

const ui = require("@opencode/ui");

const WARN_AT = 75;
const STOP_AT = 95;
const FULL = 100;
const STALE_MS = 10 * 60 * 1000;

const LABEL_W = 110;
const PERCENT_W = 44;
const RESET_W = 104;

// Bar, percent text and dot colors per tone.
const TONES = Object.freeze({
    ok: Object.freeze({ bar: "success", text: "text-base", dot: "status-success" }),
    warn: Object.freeze({ bar: "warning", text: "status-warning", dot: "status-warning" }),
    stop: Object.freeze({ bar: "danger", text: "status-danger", dot: "status-danger" }),
});

const WINDOW_RANK = Object.freeze({ weekly: 0, five_hour: 1 });

function clamp(percent) {
    if (typeof percent !== "number" || Number.isNaN(percent)) {
        return 0;
    }
    return Math.min(Math.max(percent, 0), FULL);
}

function toneOf(percent) {
    const p = clamp(percent);
    if (p >= STOP_AT) {
        return "stop";
    }
    return p >= WARN_AT ? "warn" : "ok";
}

function percentText(percent) {
    return `${Math.round(clamp(percent) * 10) / 10}%`;
}

/** A reset time as the time of day when it is today, else with its date. */
function resetText(I18n, now, ms) {
    if (typeof ms !== "number") {
        return "";
    }
    return I18n.Date(ms, "monthDay") === I18n.Date(now, "monthDay") ? I18n.Date(ms, "time") : I18n.Date(ms, "monthDayTime");
}

function ageText(I18n, now, readAt) {
    const minutes = Math.max(1, Math.floor((now - readAt) / 60000));
    if (minutes < 60) {
        return I18n.RelativeTime(-minutes, "minute");
    }
    if (minutes < 1440) {
        return I18n.RelativeTime(-Math.floor(minutes / 60), "hour");
    }
    return I18n.RelativeTime(-Math.floor(minutes / 1440), "day");
}

function limitsOf(usage) {
    return usage && usage.state === "ok" && Array.isArray(usage.limits) ? usage.limits : [];
}

/** Weekly first, then 5-hour, then the other windows in the server's order; per-model rows apart. */
function splitLimits(usage) {
    const all = limitsOf(usage);
    const perModel = all.filter((l) => l.window === "per_model");
    const main = all
        .filter((l) => l.window !== "per_model")
        .map((limit, index) => ({ limit, index }))
        .sort((a, b) => {
            const ra = WINDOW_RANK[a.limit.window] === undefined ? 2 : WINDOW_RANK[a.limit.window];
            const rb = WINDOW_RANK[b.limit.window] === undefined ? 2 : WINDOW_RANK[b.limit.window];
            return ra - rb || a.index - b.index;
        })
        .map((e) => e.limit);
    return { main, perModel };
}

/**
 * `{ until }` when a main window is used up (`until` is when the last of them resets, or null when unsaid);
 * null otherwise. A per-model row at 100 blocks that model only, so it does not make the credential limited.
 */
function limitedState(usage) {
    const full = splitLimits(usage).main.filter((l) => clamp(l.percent) >= FULL);
    if (full.length === 0) {
        return null;
    }
    const times = full.map((l) => l.resetsAt).filter((t) => typeof t === "number");
    return { until: times.length === full.length ? Math.max(...times) : null };
}

function highestPercent(usage) {
    const all = limitsOf(usage);
    return all.length === 0 ? null : Math.max(...all.map((l) => clamp(l.percent)));
}

function isSignedOut(credential, usage) {
    return credential.status === "expired" || (usage != null && usage.state === "signed_out");
}

/** The status dot: red when signed out, at a limit or from 95 %; amber from 75 %; green when active; grey when unknown. */
function dotColor(credential, usage) {
    const highest = highestPercent(usage);
    if (isSignedOut(credential, usage) || limitedState(usage) || (highest != null && highest >= STOP_AT)) {
        return TONES.stop.dot;
    }
    if (highest != null && highest >= WARN_AT) {
        return TONES.warn.dot;
    }
    return credential.status === "active" || (usage != null && usage.state === "ok") ? TONES.ok.dot : "icon-weaker";
}

/** "At limit · resets 3:00 PM", or null when no window is used up. */
function limitPill(I18n, now, usage) {
    const limited = limitedState(usage);
    if (!limited) {
        return null;
    }
    return limited.until == null ? "At limit" : `At limit · resets ${resetText(I18n, now, limited.until)}`;
}

/**
 * The lines under the table, as Leverage words them. `load` is the page's last usage call
 * (`{ tag, message }`): a reading that is missing or unavailable never hides the others.
 * Each line is `{ text, tone }` with tone "danger", "base" or "faint".
 */
function statusLines(I18n, now, credential, usage, load) {
    const lines = [];
    const signedOut = isSignedOut(credential, usage);
    if (credential.kind === "api_key") {
        if (signedOut) {
            lines.push({ text: "This key no longer works. Verify it, or set a new secret.", tone: "danger" });
        }
        lines.push({ text: "Usage is not reported for API keys.", tone: "faint" });
        return lines;
    }
    const limited = limitedState(usage);
    if (signedOut) {
        lines.push({ text: "Not signed in.", tone: "danger" });
    } else if (limited) {
        const text = limited.until == null ? "At its limit." : `At its limit until ${resetText(I18n, now, limited.until)}.`;
        lines.push({ text, tone: "danger" });
    } else if (usage && usage.state === "ok") {
        lines.push({ text: "Signed in and answering.", tone: "base" });
    } else if (usage) {
        lines.push({ text: `Unavailable.${usage.detail ? ` ${usage.detail}` : ""}`, tone: "base" });
    } else if (load.tag === "error" || load.tag === "unavailable") {
        lines.push({ text: `Unavailable. ${load.message}`, tone: "base" });
    } else {
        lines.push({ text: "Reading usage…", tone: "faint" });
    }
    if (usage && now - usage.readAt > STALE_MS) {
        lines.push({ text: `Last read ${ageText(I18n, now, usage.readAt)}.`, tone: "faint" });
    }
    return lines;
}

/**
 * The line under a provider connected in OpenCode (`OpencodeUsage.usage`), then how old the reading is when it is
 * stale. These keys are not Lever's credentials: nothing here tells the user to verify or replace them.
 */
function providerLines(I18n, now, label, usage) {
    if (!usage) {
        return [{ text: "Reading usage…", tone: "faint" }];
    }
    const lines = [];
    if (usage.state === "ok") {
        const limited = limitedState(usage);
        lines.push({ text: limited ? "At its spend limit." : "Key accepted.", tone: limited ? "danger" : "base" });
    } else if (usage.state === "signed_out") {
        lines.push({ text: `${label} refused this key.`, tone: "danger" });
    } else if (usage.state === "unavailable") {
        lines.push({ text: `Unavailable.${usage.detail ? ` ${usage.detail}` : ""}`, tone: "base" });
    } else {
        lines.push({ text: usage.detail || "Usage is not reported for this connection.", tone: "faint" });
    }
    if (now - usage.readAt > STALE_MS) {
        lines.push({ text: `Last read ${ageText(I18n, now, usage.readAt)}.`, tone: "faint" });
    }
    return lines;
}

function metricRow(limit, showReset, I18n, now, key) {
    const sub = limit.window === "per_model";
    const tone = TONES[toneOf(limit.percent)];
    const label = sub
        ? ui.row({ w: LABEL_W, gap: 6, align: "center" }, [
              ui.box({ w: 2, h: 12, radius: 1, fill: "border-base" }),
              ui.text(limit.label, { size: 11, lineHeight: 15, color: "text-weak", truncate: true, shrink: true, minW: 0 }),
          ])
        : ui.text(limit.label, { w: LABEL_W, size: 12, weight: "medium", lineHeight: 16, color: "text-base", truncate: true });
    return ui.row({ key, w: "full", gap: 10, align: "center" }, [
        label,
        ui.progressBar({ value: clamp(limit.percent), max: FULL, tone: tone.bar, height: sub ? 3 : 4, grow: 1, minW: 60 }),
        ui.text(percentText(limit.percent), {
            w: PERCENT_W,
            size: sub ? 11 : 12,
            weight: "semibold",
            lineHeight: 16,
            tabular: true,
            textAlign: "end",
            color: tone.text,
        }),
        showReset
            ? ui.text(resetText(I18n, now, limit.resetsAt), { w: RESET_W, size: 11, lineHeight: 15, color: "text-weak", textAlign: "end", truncate: true })
            : null,
    ]);
}

/** The limit table: weekly, 5-hour and the rest, a divider, then per-model rows. Null when there is no limit. */
function table(I18n, now, credentialId, usage) {
    const { main, perModel } = splitLimits(usage);
    if (main.length + perModel.length === 0) {
        return null;
    }
    const showReset = main.concat(perModel).some((l) => typeof l.resetsAt === "number");
    const rows = main.map((l, i) => metricRow(l, showReset, I18n, now, `lim-${credentialId}-${i}`));
    if (main.length > 0 && perModel.length > 0) {
        rows.push(ui.divider({ key: `lim-div-${credentialId}` }));
    }
    perModel.forEach((l, i) => rows.push(metricRow(l, showReset, I18n, now, `lim-m-${credentialId}-${i}`)));
    return ui.col({ key: `lim-${credentialId}`, w: "full", gap: 6 }, rows);
}

/** Small tiles for the figures that are not shares of a limit ("Lifetime tokens" 12.3M). */
function figures(credentialId, usage) {
    const list = usage && usage.state === "ok" && Array.isArray(usage.figures) ? usage.figures : [];
    if (list.length === 0) {
        return null;
    }
    return ui.row(
        { key: `fig-${credentialId}`, w: "full", gap: 6, wrap: true },
        list.map((f, i) =>
            ui.row({ key: `fig-${credentialId}-${i}`, gap: 5, align: "center", px: 7, py: 3, radius: 6, fill: "surface-2", border: "border-weak" }, [
                ui.text(f.label, { size: 11, lineHeight: 15, color: "text-weak" }),
                ui.text(f.value, { size: 11, weight: "semibold", lineHeight: 15, tabular: true, color: "text-base" }),
            ])
        )
    );
}

module.exports = { dotColor, limitPill, statusLines, providerLines, table, figures };
