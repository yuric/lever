// Settings > Credentials: the saved provider logins and API keys, grouped by provider, with
// Add, Verify, Rename, Set secret, Login command and Delete. State lives here and in `catalog`;
// render only reads it. Secrets are typed into fields and sent once: they are never kept.

const ui = require("@opencode/ui");
const kit = require("./kit");

const { T } = kit;
const PROVIDER_ORDER = ["anthropic", "openai", "google", "xai"];
const GOOGLE_NOTE = "Google ended Gemini CLI subscriptions for individuals, so Gemini credentials are API keys only.";

function create(env) {
    const { ctx, rpc, catalog, changed, System, I18n } = env;
    const cat = catalog.credentials;

    const labelEditor = ctx.CreateEditor("");
    const secretEditor = ctx.CreateEditor("");
    const rowEditor = ctx.CreateEditor("");

    const s = {
        // The one open row panel: { id, kind: "rename" | "secret" | "login" | "delete" }.
        panel: null,
        busy: {}, // credential id -> what it is doing
        rowMsg: {}, // credential id -> { tone: "danger" | "info" | "success", text }
        login: {}, // credential id -> { command, note }
        copied: "",
        notice: "",
        add: { open: false, provider: "anthropic", kind: "subscription", busy: false, error: "", created: null },
    };

    // ── Loading ────────────────────────────────────────────────────────────────

    // The first render of the page asks for the list once; nothing is fetched while the page is closed.
    function kick() {
        if (cat.tag === "idle") {
            cat.tag = "loading";
            task.defer(() => catalog.loadCredentials());
        }
    }

    function refresh() {
        return catalog.loadCredentials();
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

    async function run(id, action, call, onOk) {
        if (s.busy[id]) {
            return;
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

    function verify(id) {
        return run(id, "verify", () => rpc.call("credentials.verify", { id }), (out) => {
            replace(out.credential);
            const detail = out.detail || (out.ok ? "Signed in." : "Could not verify.");
            setMsg(id, out.ok ? "success" : "danger", out.reason && !out.ok ? `${detail} (${out.reason})` : detail);
        });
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
            setMsg(id, "info", "Secret saved. Press Verify to check it.");
        });
    }

    function confirmDelete(id) {
        return run(id, "delete", () => rpc.call("credentials.delete", { id }), (out) => {
            s.panel = null;
            delete s.login[id];
            if (out.keptDir) {
                s.notice = `Deleted. Lever left this folder on disk because it could not prove it created it: ${out.keptDir}`;
            }
            task.defer(refresh);
        });
    }

    // ── Add ────────────────────────────────────────────────────────────────────

    function openAdd() {
        s.add = { open: true, provider: "anthropic", kind: "subscription", busy: false, error: "", created: null };
        labelEditor.SetText("");
        secretEditor.SetText("");
        s.panel = null;
        changed.Fire();
        labelEditor.Focus();
    }

    function closeAdd() {
        s.add = { open: false, provider: "anthropic", kind: "subscription", busy: false, error: "", created: null };
        labelEditor.SetText("");
        secretEditor.SetText("");
        changed.Fire();
    }

    function setProvider(provider) {
        s.add.provider = provider;
        if (provider === "google") {
            s.add.kind = "api_key";
        }
        changed.Fire();
    }

    function setKind(kind) {
        s.add.kind = s.add.provider === "google" ? "api_key" : kind;
        changed.Fire();
    }

    async function submitAdd() {
        const a = s.add;
        if (a.busy) {
            return;
        }
        const label = labelEditor.Text().trim();
        const secret = secretEditor.Text().trim();
        if (label === "") {
            a.error = "Give the credential a label, such as Work or Personal.";
            changed.Fire();
            return;
        }
        if (a.kind === "api_key" && secret === "") {
            a.error = "An API key credential needs its key.";
            changed.Fire();
            return;
        }
        a.busy = true;
        a.error = "";
        changed.Fire();
        const input = { provider: a.provider, kind: a.kind, label };
        if (secret !== "") {
            input.secret = secret;
        }
        const res = await rpc.call("credentials.create", input);
        a.busy = false;
        if (res.ok) {
            a.created = { credential: res.data.credential, login: res.data.login || null };
            labelEditor.SetText("");
            secretEditor.SetText("");
            task.defer(refresh);
        } else {
            a.error = res.message;
        }
        changed.Fire();
    }

    function isPanel(id, kind) {
        return s.panel != null && s.panel.id === id && s.panel.kind === kind;
    }

    // ── Views ──────────────────────────────────────────────────────────────────

    const MSG_COLOR = { danger: "status-danger-strong", success: "status-success", info: "text-weak" };

    function commandBox(key, command, copyKey) {
        return ui.row({ key, w: "full", gap: 8, align: "center", pad: 8, radius: 6, fill: "surface-2" }, [
            ui.text(command, { size: 12, lineHeight: 17, mono: true, wrap: true, selectable: true, grow: 1, shrink: true, minW: 0 }),
            ui.button({
                key: `${key}-copy`,
                text: s.copied === copyKey ? "Copied" : "Copy",
                icon: "copy",
                size: "small",
                onPress: () => copy(copyKey, command),
            }),
        ]);
    }

    function loginBlock(keyPrefix, id, login) {
        return ui.col({ key: `${keyPrefix}-login`, w: "full", gap: 6 }, [
            ui.text("Run this in your terminal, then press Verify.", T.heading),
            commandBox(`${keyPrefix}-cmd`, login.command, `${keyPrefix}-cmd`),
            login.note ? ui.text(login.note, T.weak) : null,
            ui.row({ gap: 8 }, [
                ui.button({
                    key: `${keyPrefix}-verify`,
                    text: "Verify",
                    size: "small",
                    variant: "primary",
                    loading: s.busy[id] === "verify",
                    onPress: () => verify(id),
                }),
            ]),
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
        const busy = Boolean(s.busy[id]);
        if (p.kind === "rename") {
            return ui.row({ key: `p-${id}`, w: "full", gap: 8, align: "center" }, [
                ui.field({ key: `rename-${id}`, editor: rowEditor, placeholder: "Label", grow: 1, minW: 0, onSubmit: () => submitRename(id) }),
                ui.button({ key: `rename-ok-${id}`, text: "Save", size: "small", variant: "primary", loading: s.busy[id] === "rename", onPress: () => submitRename(id) }),
                ui.button({ key: `rename-x-${id}`, text: "Cancel", size: "small", onPress: closePanel }),
            ]);
        }
        if (p.kind === "secret") {
            const what = row.kind === "api_key" ? "API key" : "setup-token (from claude setup-token)";
            return ui.row({ key: `p-${id}`, w: "full", gap: 8, align: "center" }, [
                ui.field({ key: `secret-${id}`, editor: rowEditor, secure: true, placeholder: `New ${what}`, grow: 1, minW: 0, onSubmit: () => submitSecret(id) }),
                ui.button({ key: `secret-ok-${id}`, text: "Save", size: "small", variant: "primary", loading: s.busy[id] === "secret", onPress: () => submitSecret(id) }),
                ui.button({ key: `secret-x-${id}`, text: "Cancel", size: "small", onPress: closePanel }),
            ]);
        }
        if (p.kind === "login") {
            const login = s.login[id];
            if (login) {
                return loginBlock(`row-${id}`, id, login);
            }
            return ui.row({ key: `p-${id}`, gap: 8, align: "center" }, [ui.loader({ size: 14 }), ui.text("Fetching the login command", T.weak)]);
        }
        if (p.kind === "delete") {
            return ui.col({ key: `p-${id}`, w: "full", gap: 8, pad: 10, radius: 6, fill: "status-danger-bg" }, [
                ui.text(`Delete "${row.label}"? Its saved login and secret are removed from this machine. This can not be undone.`, { size: 12, lineHeight: 17, wrap: true, color: "text-base" }),
                ui.row({ gap: 8 }, [
                    ui.button({ key: `del-ok-${id}`, text: "Delete", size: "small", variant: "danger", loading: s.busy[id] === "delete", disabled: busy, onPress: () => confirmDelete(id) }),
                    ui.button({ key: `del-x-${id}`, text: "Cancel", size: "small", onPress: closePanel }),
                ]),
            ]);
        }
        return null;
    }

    function rowView(row) {
        const id = row.id;
        const busy = Boolean(s.busy[id]);
        const facts = [];
        if (row.accountEmail) {
            facts.push(row.accountEmail);
        }
        // verifiedAt is set on every check, passed or not; status says whether it passed.
        facts.push(row.verifiedAt ? `${row.status === "active" ? "Verified" : "Last checked"} ${kit.clock(I18n, row.verifiedAt)}` : "Never verified");
        const canSecret = row.kind === "api_key" || row.provider === "anthropic";
        const actions = [
            ui.button({ key: `verify-${id}`, text: "Verify", size: "small", loading: s.busy[id] === "verify", disabled: busy && s.busy[id] !== "verify", onPress: () => verify(id) }),
            ui.button({ key: `rename-btn-${id}`, text: "Rename", size: "small", pressed: isPanel(id, "rename"), disabled: busy, onPress: () => openPanel(id, "rename") }),
            canSecret
                ? ui.button({ key: `secret-btn-${id}`, text: "Set secret", size: "small", pressed: isPanel(id, "secret"), disabled: busy, onPress: () => openPanel(id, "secret") })
                : null,
            row.kind === "subscription"
                ? ui.button({ key: `login-btn-${id}`, text: "Login command", size: "small", pressed: isPanel(id, "login"), disabled: busy && s.busy[id] !== "login", onPress: () => openPanel(id, "login") })
                : null,
            ui.button({ key: `delete-btn-${id}`, text: "Delete", size: "small", variant: "danger", pressed: isPanel(id, "delete"), disabled: busy, onPress: () => openPanel(id, "delete") }),
        ];
        return ui.col({ key: `cred-${id}`, w: "full", gap: 8, pad: 12 }, [
            ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
                ui.text(row.label, { size: 14, weight: "medium", lineHeight: 19, color: "text-strong", selectable: true }),
                ui.badge({ text: kit.KIND_LABELS[row.kind] || row.kind }),
                ui.badge({ text: row.status, variant: kit.statusVariant(row.status) }),
            ]),
            ui.text(facts.join(" · "), T.weak),
            row.lastDetail
                ? ui.text(row.lastReason ? `${row.lastDetail} (${row.lastReason})` : row.lastDetail, { size: 12, lineHeight: 17, color: "text-weaker", wrap: true, selectable: true })
                : null,
            msgLine(id),
            ui.row({ w: "full", gap: 6, wrap: true }, actions),
            panelFor(row),
        ]);
    }

    function group(provider, rows) {
        const children = [];
        rows.forEach((row, i) => {
            if (i > 0) {
                children.push(ui.divider({ key: `div-${row.id}` }));
            }
            children.push(rowView(row));
        });
        return ui.col({ key: `group-${provider}`, w: "full", gap: 8 }, [
            ui.text(kit.PROVIDER_LABELS[provider] || provider, T.heading),
            ui.col({ w: "full", radius: 8, fill: "surface-1", border: "border-weak" }, children),
        ]);
    }

    function addForm() {
        const a = s.add;
        if (a.created) {
            const c = a.created.credential;
            const id = c.id;
            const live = cat.list.find((x) => x.id === id) || c;
            const body = [
                ui.text(`Added "${c.label}" (${kit.PROVIDER_LABELS[c.provider] || c.provider}, ${kit.KIND_LABELS[c.kind] || c.kind}).`, T.heading),
            ];
            if (a.created.login) {
                body.push(loginBlock("created", id, a.created.login));
            } else {
                body.push(ui.text("Press Verify to check that the key works.", T.weak));
                body.push(
                    ui.row({ gap: 8 }, [
                        ui.button({ key: "created-verify", text: "Verify", size: "small", variant: "primary", loading: s.busy[id] === "verify", onPress: () => verify(id) }),
                    ])
                );
            }
            body.push(ui.row({ gap: 8, align: "center" }, [
                ui.badge({ text: live.status, variant: kit.statusVariant(live.status) }),
                msgLine(id),
            ]));
            body.push(ui.row({ gap: 8 }, [ui.button({ key: "created-done", text: "Done", size: "small", onPress: closeAdd })]));
            return ui.col({ key: "add-created", w: "full", gap: 10, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, body);
        }
        const google = a.provider === "google";
        const needsSecret = a.kind === "api_key";
        const optionalToken = a.kind === "subscription" && a.provider === "anthropic";
        const form = [
            ui.text("Add a credential", T.heading),
            ui.row({ w: "full", gap: 12 }, [
                ui.col({ grow: 1, minW: 0 }, [
                    kit.field(
                        "Provider",
                        ui.select({
                            key: "add-provider",
                            w: "full",
                            value: a.provider,
                            options: PROVIDER_ORDER.map((p) => ({ value: p, label: kit.PROVIDER_LABELS[p] })),
                            onChange: (ev) => setProvider(ev.value),
                        })
                    ),
                ]),
                ui.col({ grow: 1, minW: 0 }, [
                    kit.field(
                        "Kind",
                        ui.select({
                            key: "add-kind",
                            w: "full",
                            value: a.kind,
                            disabled: google,
                            options: [
                                { value: "subscription", label: "Subscription (provider login)", },
                                { value: "api_key", label: "API key" },
                            ],
                            onChange: (ev) => setKind(ev.value),
                        })
                    ),
                ]),
            ]),
            google ? ui.text(GOOGLE_NOTE, T.faint) : null,
            kit.field("Label", ui.field({ key: "add-label", editor: labelEditor, placeholder: "Work, Personal, Team key", onSubmit: submitAdd })),
            needsSecret || optionalToken
                ? kit.field(
                      needsSecret ? "API key" : "Setup token (optional)",
                      ui.field({ key: "add-secret", editor: secretEditor, secure: true, placeholder: needsSecret ? "Paste the key" : "Output of claude setup-token", onSubmit: submitAdd }),
                      needsSecret ? "Stored on this machine, never shown again." : "Skip it to sign in with the login command instead."
                  )
                : null,
            a.error ? kit.banner("add-error", a.error, "danger") : null,
            ui.row({ gap: 8 }, [
                ui.button({ key: "add-submit", text: "Add credential", size: "small", variant: "primary", loading: a.busy, onPress: submitAdd }),
                ui.button({ key: "add-cancel", text: "Cancel", size: "small", disabled: a.busy, onPress: closeAdd }),
            ]),
        ];
        return ui.col({ key: "add-form", w: "full", gap: 10, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, form);
    }

    function page() {
        kick();
        const body = [];
        const loading = cat.tag === "idle" || cat.tag === "loading";
        body.push(
            ui.row({ key: "cred-top", w: "full", gap: 8, align: "center" }, [
                ui.text("Several credentials per provider, each kept in its own config folder so they never mix with your normal CLI login.", { size: 12, lineHeight: 17, color: "text-weak", wrap: true, grow: 1, shrink: true, minW: 0 }),
                ui.iconButton({ key: "cred-refresh", icon: "refresh", label: "Reload credentials", size: "small", disabled: loading, onPress: () => refresh() }),
                ui.button({ key: "cred-add", text: "Add credential", icon: "plus-small", size: "small", variant: "primary", disabled: s.add.open, onPress: openAdd }),
            ])
        );
        if (s.notice) {
            body.push(kit.banner("cred-notice", s.notice, "info", () => {
                s.notice = "";
                changed.Fire();
            }));
        }
        if (s.add.open) {
            body.push(addForm());
        }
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
        if (cat.tag === "ready" && cat.list.length === 0 && !s.add.open) {
            body.push(ui.text("No credentials yet. Add one to run Claude Code, Codex, Gemini CLI or Grok Build from a board card.", T.weak));
        }
        const known = PROVIDER_ORDER.concat(cat.list.map((c) => c.provider).filter((p) => !PROVIDER_ORDER.includes(p)));
        const seen = new Set();
        for (const provider of known) {
            if (seen.has(provider)) {
                continue;
            }
            seen.add(provider);
            const rows = cat.list.filter((c) => c.provider === provider);
            if (rows.length > 0) {
                body.push(group(provider, rows));
            }
        }
        return ui.col({ key: "lever-credentials", w: "full", gap: 14, pb: 16 }, body);
    }

    return { page, refresh };
}

module.exports = { create };
