// The "Add credential" flow on the Credentials page, as Leverage's two-step pop-up (adapted from Leverage, MIT):
// Step 1 picks a provider, Step 2 names it and signs in, then a checklist (installed, signed in, answers).
// The flow is an explicit state machine, one tag at a time:
//   closed -> pick -> name -> check -> closed
// `name` holds the form (and its error); `check` holds the created credential and its verify progress.
// Secrets are typed into the field and sent once; they are never kept.

const ui = require("@opencode/ui");
const kit = require("./kit");
const catalogModule = require("./catalog");

const { T } = kit;

const CLOSED = Object.freeze({ tag: "closed" });

function create(env, host) {
    const { ctx, rpc, catalog, changed } = env;
    const labelEditor = ctx.CreateEditor("");
    const secretEditor = ctx.CreateEditor("");
    let state = CLOSED;

    function go(next) {
        state = next;
        changed.Fire();
    }

    function open() {
        labelEditor.SetText("");
        secretEditor.SetText("");
        if (catalog.connectors.tag === "idle") {
            task.defer(() => catalog.loadConnectors());
        }
        go({ tag: "pick" });
    }

    function close() {
        labelEditor.SetText("");
        secretEditor.SetText("");
        go(CLOSED);
    }

    function choose(choice) {
        go({ tag: "name", choice, busy: false, error: "" });
        labelEditor.Focus();
    }

    async function submit() {
        const s = state;
        if (s.tag !== "name" || s.busy) {
            return;
        }
        const label = labelEditor.Text().trim();
        const secret = secretEditor.Text().trim();
        const token = s.choice.kind === "api_key";
        let error = "";
        if (label === "") {
            error = "Give it a name, such as Work or Personal.";
        } else if (token && secret === "") {
            error = "An API token needs its secret.";
        }
        if (error !== "") {
            go({ ...s, error });
            return;
        }
        const busy = { ...s, busy: true, error: "" };
        go(busy);
        const input = { provider: s.choice.provider, kind: s.choice.kind, label };
        if (token) {
            input.secret = secret;
        }
        const res = await rpc.call("credentials.create", input);
        if (state !== busy) {
            return; // cancelled while the server worked
        }
        if (!res.ok) {
            go({ tag: "name", choice: s.choice, busy: false, error: res.message });
            return;
        }
        secretEditor.SetText("");
        const credential = res.data.credential;
        const login = res.data.login || null;
        go({ tag: "check", choice: s.choice, id: credential.id, label: credential.label, login, check: { tag: "idle" } });
        task.defer(host.refresh);
        if (login === null) {
            // A token has nothing to sign in to: check it at once.
            return verify();
        }
    }

    async function verify() {
        const s = state;
        if (s.tag !== "check" || s.check.tag === "running") {
            return;
        }
        go({ ...s, check: { tag: "running" } });
        const out = await host.verify(s.id);
        if (state.tag !== "check" || state.id !== s.id) {
            return;
        }
        go({ ...state, check: { tag: "done", ok: Boolean(out && out.ok), reason: out ? out.reason : undefined, detail: out ? out.detail : "Could not verify." } });
    }

    // ── Views ──────────────────────────────────────────────────────────────────

    function frame(children) {
        return ui.col({ key: "add-flow", w: "full", gap: 10, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, children);
    }

    function choiceButtons(prefix, choices) {
        return ui.row(
            { w: "full", gap: 8, wrap: true },
            choices.map((c) => ui.button({ key: `${prefix}-${c.provider}`, text: c.label, variant: "outline", size: "small", onPress: () => choose(c) }))
        );
    }

    function pickView() {
        return frame([
            ui.text("Add credential", T.title),
            ui.text("Step 1 of 2. Which provider?", T.heading),
            ui.text("Logins", T.label),
            choiceButtons("pick-login", catalogModule.LOGIN_CHOICES),
            ui.text("API tokens", T.label),
            choiceButtons("pick-token", catalogModule.TOKEN_CHOICES),
            ui.row({ gap: 8 }, [ui.button({ key: "add-cancel", text: "Cancel", size: "small", onPress: close })]),
        ]);
    }

    function nameView(s) {
        const token = s.choice.kind === "api_key";
        return frame([
            ui.text("Add credential", T.title),
            ui.text(token ? "Step 2 of 2. Name it and paste its key." : "Step 2 of 2. Name it and sign in.", T.heading),
            ui.text(`${s.choice.label} ${token ? "API token" : "login"}`, T.weak),
            kit.field(
                token ? "Name for this token" : "Name for this login",
                ui.field({ key: "add-label", editor: labelEditor, placeholder: "Personal", readOnly: s.busy, onSubmit: submit }),
                token ? null : "Next you get a command to run in a terminal. Lever then checks that the tool is installed, signed in and answering."
            ),
            token
                ? kit.field(
                      "API token",
                      ui.field({ key: "add-secret", editor: secretEditor, secure: true, placeholder: "Paste the token", readOnly: s.busy, onSubmit: submit }),
                      "Stored on this machine and never shown again."
                  )
                : null,
            s.error ? kit.banner("add-error", s.error, "danger") : null,
            ui.row({ gap: 8 }, [
                ui.button({ key: "add-back", text: "Back", size: "small", disabled: s.busy, onPress: () => go({ tag: "pick" }) }),
                ui.button({ key: "add-submit", text: token ? "Add token" : "Create login", size: "small", variant: "primary", loading: s.busy, onPress: submit }),
                ui.button({ key: "add-cancel", text: "Cancel", size: "small", disabled: s.busy, onPress: close }),
            ]),
        ]);
    }

    function checkIcon(item) {
        if (item === "work") {
            return ui.loader({ size: 14 });
        }
        if (item === "ok") {
            return ui.icon("check", { size: 14, tone: "success" });
        }
        if (item === "fail") {
            return ui.icon("close", { size: 14, tone: "danger" });
        }
        return ui.box({ w: 10, h: 10, radius: 5, border: "border-base", m: 2 });
    }

    // installed -> signed in -> answers, from `connectors.list` and the last `credentials.verify`.
    function checklist(s) {
        const info = catalog.connectorFor(s.choice.provider, s.choice.kind);
        const tool = info ? kit.connectorLabel(info.id) : s.choice.label;
        const c = s.check;
        // OpenRouter has no CLI: Lever's own OpenCode agent runs it and is always installed, so that step is not a check.
        const builtIn = s.choice.provider === "openrouter";
        let installed = "wait";
        if (builtIn) {
            installed = "ok";
        } else if (info) {
            installed = info.installed ? "ok" : "fail";
        } else if (catalog.connectors.tag === "ready") {
            installed = "fail";
        } else if (catalog.connectors.tag === "loading") {
            installed = "work";
        }
        const reason = c.tag === "done" ? c.reason : undefined;
        let signedIn = c.tag === "running" ? "work" : "wait";
        let answers = "wait";
        if (c.tag === "done") {
            if (c.ok) {
                signedIn = "ok";
                answers = "ok";
            } else if (reason === "not_logged_in" || reason === "auth_failed" || reason === "wrong_auth") {
                signedIn = "fail";
            } else {
                answers = "fail";
            }
        }
        const token = s.choice.kind === "api_key";
        const items = [
            [installed, builtIn ? "Lever's OpenCode agent is built in" : `${tool} is installed`, installed === "fail" ? (info ? `${tool} is not installed on this machine.` : "This server does not offer that tool.") : ""],
            [signedIn, token ? "The token is accepted" : `You are signed in to ${tool}`, ""],
            [answers, builtIn ? `${s.choice.label} reports the key's credit use` : `${tool} answers a short test`, ""],
        ];
        const rows = items.map(([item, text, detail], i) =>
            ui.row({ key: `chk-${i}`, w: "full", gap: 8, align: "center" }, [
                checkIcon(item),
                ui.text(text, { size: 13, lineHeight: 18, color: item === "wait" ? "text-weak" : "text-base" }),
                detail ? ui.text(detail, { size: 12, lineHeight: 17, color: "status-danger-strong", wrap: true, shrink: true, minW: 0 }) : null,
            ])
        );
        const failure = c.tag === "done" && !c.ok ? kit.banner("chk-detail", c.detail || "Could not verify.", "danger") : null;
        return ui.col({ key: "chk", w: "full", gap: 6 }, rows.concat([failure]));
    }

    function checkView(s) {
        const step = s.choice.kind === "api_key" ? "Step 2 of 2. Name it and paste its key." : "Step 2 of 2. Name it and sign in.";
        const body = [ui.text("Add credential", T.title), ui.text(step, T.heading), ui.text(`${s.label} · ${s.choice.label}`, T.weak)];
        if (s.login) {
            body.push(host.loginBlock("add", s.id, s.login, s.check.tag === "running", verify));
        } else if (s.check.tag === "done" && !s.check.ok) {
            body.push(ui.row({ gap: 8 }, [ui.button({ key: "add-verify", text: "Verify again", size: "small", variant: "primary", onPress: verify })]));
        }
        body.push(checklist(s));
        body.push(ui.row({ gap: 8 }, [ui.button({ key: "add-done", text: "Done", size: "small", variant: s.check.tag === "done" && s.check.ok ? "primary" : "neutral", onPress: close })]));
        return frame(body);
    }

    function view() {
        if (state.tag === "pick") {
            return pickView();
        }
        if (state.tag === "name") {
            return nameView(state);
        }
        if (state.tag === "check") {
            return checkView(state);
        }
        return null;
    }

    return { open, view, isOpen: () => state.tag !== "closed" };
}

module.exports = { create };
