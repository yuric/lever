// Settings > Credentials, modelled on Leverage's Credentials screen (adapted from Leverage, MIT): Logins and API
// tokens, each grouped by provider, one card per credential with its plan, account and usage limits.
// State lives here and in `catalog`; render only reads it. Secrets are typed into fields and sent once: never kept.
//
// Usage (`credentials.usage`) is fetched without `refresh` when the page opens, on every `credentials` changed event
// and every 60 s while the page is open; the page never waits on it. A reading that is missing or unavailable
// shows as such on its own card and never hides the others.
// The providers connected in OpenCode (`opencode.usage`) are fetched on the same events, with `refresh` only from the
// page's Refresh button. If that call fails (an older server too) their section is left out; nothing else changes.

const ui = require("@opencode/ui");
const kit = require("./kit");
const usageView = require("./usage-view");
const addModule = require("./credentials-add");
const catalogModule = require("./catalog");

const { T } = kit;
const PROVIDER_ORDER = ["anthropic", "openai", "google", "xai", "openrouter"];
// Lever 0.1.1 saved OpenRouter keys of its own. They still list so they can be removed; the server refuses all else.
const RETIRED = Object.freeze(["openrouter"]);
const POLL_SECONDS = 60;

// The provider's mark: an initial on its own color.
const MARKS = Object.freeze({
    anthropic: Object.freeze({ letter: "C", fill: "avatar-orange" }),
    openai: Object.freeze({ letter: "O", fill: "avatar-green" }),
    google: Object.freeze({ letter: "G", fill: "avatar-blue" }),
    xai: Object.freeze({ letter: "X", fill: "avatar-purple" }),
    openrouter: Object.freeze({ letter: "R", fill: "avatar-pink" }),
});

const LINE_COLOR = Object.freeze({ danger: "status-danger-strong", base: "text-weak", faint: "text-weaker" });
const MSG_COLOR = Object.freeze({ danger: "status-danger-strong", success: "status-success", info: "text-weak" });

function create(env) {
    const { ctx, rpc, catalog, changed, System, I18n, Menu, Dialog, App } = env;
    const cat = catalog.credentials;

    const rowEditor = ctx.CreateEditor("");

    const s = {
        // The one open row panel: { id, kind: "rename" | "secret" | "login" }.
        panel: null,
        busy: {}, // credential id -> what it is doing
        rowMsg: {}, // credential id -> { tone: "danger" | "info" | "success", text }
        login: {}, // credential id -> { command, note }
        copied: "",
        notice: "",
    };

    // The last readings by credential id, and how the last `credentials.usage` call went.
    // `pending` counts calls made with `refresh`, which read now and can take a while.
    const usage = { tag: "idle", byId: {}, message: "", pending: 0 };
    // The last `opencode.usage` call: `providers` are its answer, shown only while `tag` is "ready". `seq` makes a
    // late reply to an older call give way to a newer one.
    const oc = { tag: "idle", providers: [], pending: 0, seq: 0 };
    // While the page is open: waiting for the next 60 s tick. Otherwise stopped.
    let poll = { tag: "stopped" };

    // ── Loading ────────────────────────────────────────────────────────────────

    function onPage() {
        const route = App.Route();
        return Boolean(route && route.kind === "settings" && typeof route.settingsPage === "string" && route.settingsPage.endsWith("credentials"));
    }

    /** Keeps the newer reading of each credential, so replies that arrive out of order cannot go back in time. */
    function merge(readings) {
        for (const r of readings) {
            const old = usage.byId[r.credentialId];
            if (!old || r.readAt >= old.readAt) {
                usage.byId[r.credentialId] = r;
            }
        }
    }

    async function loadUsage(refresh, ids) {
        if (usage.tag === "idle") {
            usage.tag = "loading";
        }
        if (refresh) {
            usage.pending += 1;
        }
        changed.Fire();
        const input = {};
        if (refresh) {
            input.refresh = true;
        }
        if (ids) {
            input.ids = ids;
        }
        const res = await rpc.call("credentials.usage", input);
        if (refresh) {
            usage.pending -= 1;
        }
        if (res.ok && Array.isArray(res.data.usage)) {
            merge(res.data.usage);
            usage.tag = "ready";
            usage.message = "";
        } else {
            usage.tag = res.ok ? "error" : res.unavailable ? "unavailable" : "error";
            usage.message = res.ok ? "The server's answer was not what Lever expects." : res.message;
        }
        changed.Fire();
    }

    async function loadOpencode(refresh) {
        const seq = ++oc.seq;
        if (oc.tag === "idle") {
            oc.tag = "loading";
        }
        if (refresh) {
            oc.pending += 1;
        }
        changed.Fire();
        const res = await rpc.call("opencode.usage", refresh ? { refresh: true } : {});
        if (refresh) {
            oc.pending -= 1;
        }
        if (seq === oc.seq) {
            if (res.ok && Array.isArray(res.data.providers)) {
                oc.providers = res.data.providers;
                oc.tag = "ready";
            } else {
                oc.providers = [];
                oc.tag = "error";
            }
        }
        changed.Fire();
    }

    function refresh() {
        const list = catalog.loadCredentials();
        if (onPage()) {
            loadUsage(false);
            loadOpencode(false);
        }
        return list;
    }

    function schedule() {
        poll = { tag: "waiting", handle: task.delay(POLL_SECONDS, tick) };
    }

    function tick() {
        poll = { tag: "stopped" };
        if (!onPage()) {
            return;
        }
        loadUsage(false);
        loadOpencode(false);
        schedule();
    }

    // Starts the 60 s poll when the page opens and stops it when the page closes.
    function syncPolling() {
        if (onPage() && poll.tag === "stopped") {
            loadUsage(false);
            loadOpencode(false);
            if (cat.tag === "ready") {
                catalog.loadCredentials();
            }
            schedule();
        } else if (!onPage() && poll.tag === "waiting") {
            task.cancel(poll.handle);
            poll = { tag: "stopped" };
        }
    }
    App.RouteChanged.Connect(syncPolling);

    // The first render of the page asks for the list once; nothing is fetched while the page has never been open.
    function kick() {
        if (cat.tag === "idle") {
            cat.tag = "loading";
            task.defer(() => catalog.loadCredentials());
        }
        if (usage.tag === "idle") {
            task.defer(() => loadUsage(false));
        }
        if (oc.tag === "idle") {
            task.defer(() => loadOpencode(false));
        }
        syncPolling();
    }

    function replace(credential) {
        const i = cat.list.findIndex((c) => c.id === credential.id);
        if (i >= 0) {
            cat.list = cat.list.slice(0, i).concat([credential], cat.list.slice(i + 1));
        }
    }

    function setMsg(id, tone, text) {
        s.rowMsg[id] = { tone, text };
    }

    /** Runs one action on a credential. Answers the server's data, or null after showing why it failed. */
    async function run(id, action, call, onOk) {
        if (s.busy[id]) {
            return null;
        }
        s.busy[id] = action;
        delete s.rowMsg[id];
        changed.Fire();
        const res = await call();
        delete s.busy[id];
        if (res.ok) {
            onOk(res.data);
        } else {
            setMsg(id, "danger", res.message);
        }
        changed.Fire();
        return res.ok ? res.data : null;
    }

    // ── Copy ───────────────────────────────────────────────────────────────────

    function copy(key, text) {
        System.CopyText(text);
        s.copied = key;
        changed.Fire();
        task.delay(2, () => {
            if (s.copied === key) {
                s.copied = "";
                changed.Fire();
            }
        });
    }

    // ── Row actions ────────────────────────────────────────────────────────────

    async function verify(id) {
        const out = await run(id, "verify", () => rpc.call("credentials.verify", { id }), (data) => {
            replace(data.credential);
            const detail = data.detail || (data.ok ? "Signed in." : "Could not verify.");
            setMsg(id, data.ok ? "success" : "danger", data.reason && !data.ok ? `${detail} (${data.reason})` : detail);
        });
        if (out) {
            loadUsage(true, [id]);
        }
        return out;
    }

    async function verifyAll() {
        await Promise.all(cat.list.filter((c) => !RETIRED.includes(c.provider)).map((c) => verify(c.id)));
    }

    function openPanel(id, kind) {
        if (s.panel && s.panel.id === id && s.panel.kind === kind) {
            s.panel = null;
            changed.Fire();
            return;
        }
        s.panel = { id, kind };
        delete s.rowMsg[id];
        const row = cat.list.find((c) => c.id === id);
        if (kind === "rename") {
            rowEditor.SetText(row ? row.label : "");
            rowEditor.Focus();
        } else if (kind === "secret") {
            rowEditor.SetText("");
            rowEditor.Focus();
        } else if (kind === "login") {
            fetchLogin(id);
        }
        changed.Fire();
    }

    function closePanel() {
        s.panel = null;
        rowEditor.SetText("");
        changed.Fire();
    }

    function fetchLogin(id) {
        return run(id, "login", () => rpc.call("credentials.login", { id }), (out) => {
            s.login[id] = { command: out.command, note: out.note };
        });
    }

    function submitRename(id) {
        const label = rowEditor.Text().trim();
        if (label === "") {
            setMsg(id, "danger", "A label can not be empty.");
            changed.Fire();
            return;
        }
        return run(id, "rename", () => rpc.call("credentials.rename", { id, label }), (out) => {
            replace(out.credential);
            s.panel = null;
        });
    }

    function submitSecret(id) {
        const secret = rowEditor.Text();
        if (secret.trim() === "") {
            setMsg(id, "danger", "Type the secret first.");
            changed.Fire();
            return;
        }
        return run(id, "secret", () => rpc.call("credentials.setSecret", { id, secret: secret.trim() }), (out) => {
            replace(out.credential);
            rowEditor.SetText("");
            s.panel = null;
            setMsg(id, "info", "Secret saved. Choose Verify to check it.");
        });
    }

    async function remove(row) {
        const id = row.id;
        const confirmed = await Dialog.ConfirmAsync({
            title: `Remove ${row.label}?`,
            body: "Its saved login and secret are removed from this machine. You can add it again later.",
            confirmLabel: "Remove",
            destructive: true,
        });
        if (!confirmed) {
            return;
        }
        return run(id, "delete", () => rpc.call("credentials.delete", { id }), (out) => {
            if (s.panel && s.panel.id === id) {
                s.panel = null;
            }
            delete s.login[id];
            delete usage.byId[id];
            if (out.keptDir) {
                s.notice = `Removed. Lever left this folder on disk because it could not prove it created it: ${out.keptDir}`;
            }
            task.defer(refresh);
        });
    }

    async function openMenu(row) {
        const id = row.id;
        const busy = Boolean(s.busy[id]);
        const items = [];
        if (!RETIRED.includes(row.provider)) {
            items.push({ id: "rename", title: "Rename", enabled: !busy }, { id: "verify", title: "Verify", enabled: !busy });
            if (row.kind === "subscription") {
                items.push({ id: "login", title: "Sign in again", enabled: !busy || s.busy[id] === "login" });
            } else {
                items.push({ id: "secret", title: "Set secret", enabled: !busy });
            }
            items.push({ kind: "separator" });
        }
        items.push({ id: "remove", title: "Remove", danger: true, enabled: !busy });
        const picked = await Menu.OpenAsync({ anchorKey: `menu-${id}`, items, label: `Actions for ${row.label}`, align: "end" });
        if (picked === "verify") {
            verify(id);
        } else if (picked === "remove") {
            remove(row);
        } else if (picked) {
            openPanel(id, picked);
        }
    }

    // ── Views ──────────────────────────────────────────────────────────────────

    function commandBox(key, command) {
        return ui.row({ key, w: "full", gap: 8, align: "center", pad: 8, radius: 6, fill: "surface-2" }, [
            ui.text(command, { size: 12, lineHeight: 17, mono: true, wrap: true, selectable: true, grow: 1, shrink: true, minW: 0 }),
            ui.button({ key: `${key}-copy`, text: s.copied === key ? "Copied" : "Copy", icon: "copy", size: "small", onPress: () => copy(key, command) }),
        ]);
    }

    /** The login command to run in a terminal, with the Verify button that checks it. */
    function loginBlock(prefix, id, login, verifying, onVerify) {
        return ui.col({ key: `${prefix}-login`, w: "full", gap: 6 }, [
            ui.text("Run this in your terminal, then press Verify.", T.heading),
            commandBox(`${prefix}-cmd`, login.command),
            login.note ? ui.text(login.note, T.weak) : null,
            ui.row({ gap: 8 }, [ui.button({ key: `${prefix}-verify`, text: "Verify", size: "small", variant: "primary", loading: verifying, onPress: onVerify })]),
        ]);
    }

    function msgLine(id) {
        const m = s.rowMsg[id];
        if (!m) {
            return null;
        }
        return ui.text(m.text, { size: 12, lineHeight: 17, color: MSG_COLOR[m.tone] || "text-weak", wrap: true, selectable: true });
    }

    function panelFor(row) {
        const p = s.panel;
        if (!p || p.id !== row.id) {
            return null;
        }
        const id = row.id;
        if (p.kind === "rename") {
            return ui.row({ key: `p-${id}`, w: "full", gap: 8, align: "center" }, [
                ui.field({ key: `rename-${id}`, editor: rowEditor, placeholder: "Label", grow: 1, minW: 0, onSubmit: () => submitRename(id) }),
                ui.button({ key: `rename-ok-${id}`, text: "Save", size: "small", variant: "primary", loading: s.busy[id] === "rename", onPress: () => submitRename(id) }),
                ui.button({ key: `rename-x-${id}`, text: "Cancel", size: "small", onPress: closePanel }),
            ]);
        }
        if (p.kind === "secret") {
            return ui.row({ key: `p-${id}`, w: "full", gap: 8, align: "center" }, [
                ui.field({ key: `secret-${id}`, editor: rowEditor, secure: true, placeholder: "New API token", grow: 1, minW: 0, onSubmit: () => submitSecret(id) }),
                ui.button({ key: `secret-ok-${id}`, text: "Save", size: "small", variant: "primary", loading: s.busy[id] === "secret", onPress: () => submitSecret(id) }),
                ui.button({ key: `secret-x-${id}`, text: "Cancel", size: "small", onPress: closePanel }),
            ]);
        }
        const login = s.login[id];
        if (login) {
            return loginBlock(`row-${id}`, id, login, s.busy[id] === "verify", () => verify(id));
        }
        return ui.row({ key: `p-${id}`, gap: 8, align: "center" }, [ui.loader({ size: 14 }), ui.text("Fetching the login command", T.weak)]);
    }

    function mark(provider) {
        const m = MARKS[provider] || { letter: "?", fill: "surface-3" };
        return ui.box({ w: 22, h: 22, radius: 6, fill: m.fill, center: true }, [
            ui.text(m.letter, { size: 12, weight: "semibold", lineHeight: 16, color: "avatar-text" }),
        ]);
    }

    function cardView(row, now) {
        const id = row.id;
        const reading = usage.byId[id] || null;
        const plan = reading && reading.plan;
        const email = (reading && reading.accountEmail) || row.accountEmail;
        const pill = usageView.limitPill(I18n, now, reading);
        const retired = RETIRED.includes(row.provider);
        const shown = retired
            ? [{ text: (reading && reading.detail) || "No longer used. Remove it.", tone: "faint" }]
            : usageView.statusLines(I18n, now, row, reading, usage);
        const lines = shown.map((l, i) =>
            ui.text(l.text, { key: `line-${id}-${i}`, size: 12, lineHeight: 17, color: LINE_COLOR[l.tone], wrap: true, selectable: true })
        );
        const verified = row.verifiedAt ? `${row.status === "active" ? "Verified" : "Last checked"} ${kit.clock(I18n, row.verifiedAt)}.` : "Never verified.";
        return ui.col({ key: `cred-${id}`, w: "full", gap: 10, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                mark(row.provider),
                ui.box({ w: 8, h: 8, radius: 4, fill: retired ? "icon-weaker" : usageView.dotColor(row, reading) }),
                ui.text(row.label, { size: 14, weight: "medium", lineHeight: 19, color: "text-strong", selectable: true, truncate: true, shrink: true, minW: 0 }),
                plan ? ui.badge({ text: plan }) : null,
                pill ? ui.badge({ text: pill, variant: "danger" }) : null,
                ui.text(email || "", { size: 12, lineHeight: 17, color: "text-weak", truncate: true, grow: 1, shrink: true, minW: 0 }),
                s.busy[id] ? ui.loader({ size: 14 }) : null,
                ui.iconButton({ key: `menu-${id}`, icon: "outline-dots", variant: "ghost-muted", size: "small", label: `Actions for ${row.label}`, menuTrigger: true, onPress: () => openMenu(row) }),
            ]),
            usageView.table(I18n, now, id, reading),
            usageView.figures(id, reading),
            ui.col({ w: "full", gap: 2 }, retired ? lines : lines.concat([ui.text(verified, T.faint)])),
            msgLine(id),
            panelFor(row),
        ]);
    }

    // A login is headed by the tool that runs it (Antigravity for Google), an API token by its provider.
    function heading(kind, provider) {
        if (RETIRED.includes(provider)) {
            return "OpenRouter (no longer used)";
        }
        const choices = kind === "subscription" ? catalogModule.LOGIN_CHOICES : catalogModule.TOKEN_CHOICES;
        const choice = choices.find((c) => c.provider === provider);
        return choice ? choice.label : kit.PROVIDER_LABELS[provider] || provider;
    }

    /** A provider connected in OpenCode: read-only, so no actions menu. */
    function opencodeCard(p, now) {
        const id = `opencode-${p.provider}`;
        const reading = p.usage || null;
        const pill = usageView.limitPill(I18n, now, reading);
        const lines = usageView.providerLines(I18n, now, p.label, reading).map((l, i) =>
            ui.text(l.text, { key: `line-${id}-${i}`, size: 12, lineHeight: 17, color: LINE_COLOR[l.tone], wrap: true, selectable: true })
        );
        // Not a Lever credential, so the dot goes by the reading alone.
        const dot = usageView.dotColor({ status: reading && reading.state === "ok" ? "active" : "unknown" }, reading);
        return ui.col({ key: `cred-${id}`, w: "full", gap: 10, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                mark(p.provider),
                ui.box({ w: 8, h: 8, radius: 4, fill: dot }),
                ui.text(p.label, { size: 14, weight: "medium", lineHeight: 19, color: "text-strong", selectable: true, truncate: true, shrink: true, minW: 0 }),
                ui.badge({ text: p.source }),
                pill ? ui.badge({ text: pill, variant: "danger" }) : null,
            ]),
            usageView.table(I18n, now, id, reading),
            usageView.figures(id, reading),
            ui.col({ w: "full", gap: 2 }, lines),
        ]);
    }

    function opencodeSection(now) {
        if (oc.tag !== "ready") {
            return null;
        }
        const body = [
            ui.text("In OpenCode", T.title),
            ui.text("Keys connected in Settings \u2192 Providers. Lever reads their credit use and never stores them.", T.weak),
        ];
        for (const p of oc.providers) {
            if (p.source) {
                body.push(opencodeCard(p, now));
            } else {
                body.push(ui.text(`${p.label} is not connected. Connect it in Settings \u2192 Providers to see its credit use here and run cards on ${p.provider}/… models.`, T.weak));
            }
        }
        return ui.col({ key: "section-opencode", w: "full", gap: 10 }, body);
    }

    function group(key, title, rows, now) {
        return ui.col({ key: `group-${key}`, w: "full", gap: 8 }, [
            ui.text(title, { size: 12, weight: "medium", lineHeight: 17, color: "text-weak" }),
            ...rows.map((row) => cardView(row, now)),
        ]);
    }

    function section(key, title, rows, emptyText, now) {
        const known = PROVIDER_ORDER.concat(rows.map((c) => c.provider).filter((p) => !PROVIDER_ORDER.includes(p)));
        const body = [ui.text(title, T.title)];
        if (rows.length === 0 && cat.tag === "ready") {
            body.push(ui.text(emptyText, T.weak));
        }
        for (const provider of new Set(known)) {
            const mine = rows.filter((c) => c.provider === provider);
            if (mine.length > 0) {
                body.push(group(`${key}-${provider}`, heading(mine[0].kind, provider), mine, now));
            }
        }
        return ui.col({ key: `section-${key}`, w: "full", gap: 10 }, body);
    }

    const add = addModule.create(env, { refresh, verify, loginBlock });

    function page() {
        kick();
        const now = System.Now();
        const loading = cat.tag === "idle" || cat.tag === "loading";
        const verifying = cat.list.some((c) => s.busy[c.id] === "verify");
        const body = [
            ui.row({ key: "cred-top", w: "full", gap: 8, align: "center" }, [
                ui.text("Several credentials per provider, each kept in its own config folder so they never mix with your normal CLI login.", { size: 12, lineHeight: 17, color: "text-weak", wrap: true, grow: 1, shrink: true, minW: 0 }),
                ui.button({ key: "cred-refresh", text: "Refresh", icon: "refresh", size: "small", loading: usage.pending + oc.pending > 0, disabled: loading, onPress: () => { loadUsage(true); loadOpencode(true); } }),
                ui.button({ key: "cred-verify-all", text: "Verify all", size: "small", loading: verifying, disabled: loading || cat.list.length === 0, onPress: verifyAll }),
                ui.button({ key: "cred-add", text: "Add credential", icon: "plus-small", size: "small", variant: "primary", disabled: add.isOpen(), onPress: add.open }),
            ]),
        ];
        if (s.notice) {
            body.push(kit.banner("cred-notice", s.notice, "info", () => {
                s.notice = "";
                changed.Fire();
            }));
        }
        body.push(add.view());
        if (cat.tag === "unavailable") {
            body.push(kit.banner("cred-unavailable", cat.message, "danger"));
        } else if (cat.tag === "error") {
            body.push(kit.banner("cred-error", cat.message, "danger"));
            body.push(ui.row({}, [ui.button({ key: "cred-retry", text: "Try again", size: "small", onPress: () => refresh() })]));
        } else if (cat.tag === "ready" && cat.message) {
            body.push(kit.banner("cred-stale", cat.message, "danger"));
        }
        if (loading && cat.list.length === 0) {
            body.push(ui.row({ key: "cred-loading", gap: 8, align: "center" }, [ui.loader({ size: 14 }), ui.text("Loading credentials", T.weak)]));
        }
        body.push(section("logins", "Logins", cat.list.filter((c) => c.kind === "subscription"), "No logins yet. Add one so an agent can run on it.", now));
        body.push(section("tokens", "API tokens", cat.list.filter((c) => c.kind === "api_key"), "No API tokens yet.", now));
        body.push(opencodeSection(now));
        return ui.col({ key: "lever-credentials", w: "full", gap: 18, pb: 16 }, body);
    }

    return { page, refresh };
}

module.exports = { create };
