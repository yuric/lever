// The Board dialog's views: the four columns, the card form and a card's detail. Pure: they read
// the controller's `state` and build nodes; every press calls back into the controller.

const ui = require("@opencode/ui");
const kit = require("./kit");
const { COLUMNS } = require("./board");

const { T } = kit;
const GROUP = "lever-card";

function create(env, board) {
    const { catalog, Layout, I18n } = env;
    const state = board.state;
    const credentials = () => catalog.credentials.list;

    // ── Board ──────────────────────────────────────────────────────────────────

    function runLine(card) {
        const run = board.latestRun(card);
        if (run == null) {
            return null;
        }
        if (run.state === "running") {
            return ui.row({ gap: 6, align: "center" }, [ui.loader({ size: 12 }), ui.text("Running", { size: 11, lineHeight: 15, color: "text-interactive" })]);
        }
        return ui.badge({ text: run.state, variant: kit.runVariant(run.state) });
    }

    function cardView(card) {
        const hint = state.hint;
        const marker = hint && hint.cardId === card.id ? hint.placement : "";
        const face = ui.col(
            {
                key: `card-${card.id}`,
                w: "full",
                gap: 6,
                pad: 10,
                radius: 8,
                fill: "bg-base",
                border: marker ? "accent" : "border-weak",
                hover: "surface-hover",
                role: "button",
                label: card.title,
                onPress: () => board.openDetail(card.id),
            },
            [
                ui.text(card.title, { size: 13, weight: "medium", lineHeight: 18, color: "text-strong", wrap: true, maxLines: 3 }),
                ui.text(kit.agentLabel(card.agent, credentials()), { size: 11, lineHeight: 15, color: "text-weak", truncate: true }),
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    runLine(card),
                    card.worktree ? ui.text(card.worktree.branch, { size: 11, lineHeight: 15, color: "text-weaker", mono: true, truncate: true, grow: 1, shrink: true, minW: 0 }) : null,
                ]),
            ]
        );
        const bar = (top, bottom) =>
            ui.col({ key: `bar-${card.id}-${marker}`, w: "full", h: 3, radius: 2, fill: "accent", pin: { left: 0, right: 0, top, bottom } });
        return ui.dragItem(
            {
                key: `drag-${card.id}`,
                group: GROUP,
                data: card.id,
                label: card.title.length > 28 ? `${card.title.slice(0, 27)}…` : card.title,
                w: "full",
                onDragEnd: () => board.endDrag(),
            },
            [
                ui.dropZone(
                    {
                        key: `drop-${card.id}`,
                        group: GROUP,
                        w: "full",
                        onDragOver: (ev) => board.dragOverCard(card.id, ev),
                        onDrop: (ev) => board.dropOnCard(card.id, ev),
                    },
                    [ui.box({ w: "full" }, [face, marker === "before" ? bar(-5, undefined) : null, marker === "after" ? bar(undefined, -5) : null])]
                ),
            ]
        );
    }

    function columnView(column, cards) {
        const hint = state.hint;
        const over = hint != null && hint.status === column.status;
        const items = cards.map(cardView);
        items.push(
            ui.dropZone(
                {
                    key: `fill-${column.status}`,
                    group: GROUP,
                    w: "full",
                    grow: 1,
                    minH: 56,
                    onDragOver: (ev) => board.dragOverColumn(column.status, ev),
                    onDrop: (ev) => board.dropOnColumn(column.status, ev),
                },
                [
                    ui.col({ w: "full", h: "full", center: true, radius: 6, border: over ? "accent" : undefined }, [
                        cards.length === 0 ? ui.text(over ? "Drop here" : "No cards", { size: 12, color: "text-weaker" }) : null,
                    ]),
                ]
            )
        );
        return ui.col(
            { key: `col-${column.status}`, grow: 1, minW: 0, minH: 0, gap: 8, pad: 8, radius: 10, fill: "surface-1", border: over ? "accent" : "border-weak" },
            [
                ui.row({ w: "full", gap: 8, align: "center", px: 4, pt: 2 }, [
                    ui.text(column.title, T.heading),
                    ui.badge({ text: String(cards.length) }),
                ]),
                ui.col({ key: `body-${column.status}`, w: "full", grow: 1, minH: 0, gap: 8, scrollY: true }, items),
            ]
        );
    }

    function centered(children) {
        return ui.col({ w: "full", grow: 1, center: true, gap: 10, pad: 24 }, children);
    }

    function boardBody() {
        const l = state.load;
        if (l.tag === "nodir") {
            return centered([ui.text("Open a project folder to use its board.", T.body)]);
        }
        if (l.tag === "loading" || (l.tag === "idle" && l.board == null)) {
            return centered([ui.loader({ size: 20 }), ui.text("Loading the board", T.weak)]);
        }
        if (l.tag === "unavailable" || l.tag === "error" || l.board == null) {
            return centered([
                ui.col({ w: "full", maxW: 520 }, [kit.banner("board-error", l.message || "The board could not be loaded.", "danger")]),
                l.tag === "unavailable" ? null : ui.button({ key: "board-retry", text: "Try again", size: "small", onPress: () => board.loadBoard(false) }),
            ]);
        }
        const b = l.board;
        return ui.col({ w: "full", grow: 1, minH: 0, gap: 10 }, [
            state.banner ? kit.banner("board-banner", state.banner, "danger", () => board.dismissBanner()) : null,
            ui.row({ key: "columns", w: "full", grow: 1, minH: 0, gap: 10 }, COLUMNS.map((c) => columnView(c, board.columnCards(b, c.status)))),
        ]);
    }

    function boardPage() {
        const b = state.load.board;
        return ui.col({ key: "board-page", w: "full", grow: 1, minH: 0, gap: 12, px: 16, pb: 16 }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(b ? "Each card runs in its own git worktree. Drag a card to change its column." : "", { size: 12, color: "text-weak", grow: 1, shrink: true, minW: 0, truncate: true }),
                ui.iconButton({ key: "board-refresh", icon: "refresh", label: "Reload the board", size: "small", onPress: () => board.loadBoard(false) }),
                ui.button({ key: "new-card", text: "New card", icon: "plus-small", size: "small", variant: "primary", disabled: !b, onPress: () => board.openForm("new") }),
            ]),
            boardBody(),
        ]);
    }

    // ── Form ───────────────────────────────────────────────────────────────────

    function formPage() {
        const f = state.form;
        const cat = catalog;
        const edit = f.mode === "edit";
        const choices = cat.agentChoices(f.connector);
        const agentOptions = (choices.length > 0 ? choices : [{ id: "opencode", label: "OpenCode" }]).map((c) => ({ value: c.id, label: c.label || kit.connectorLabel(c.id) }));
        const info = cat.connector(f.connector);
        const isOpenCode = f.connector === "opencode";
        const creds = cat.credentialsFor(f.connector);
        const label = kit.connectorLabel(f.connector);
        const body = [];
        body.push(kit.field("Title", ui.field({ key: "form-title", editor: board.editors.title, placeholder: "What should the agent do?", onSubmit: () => board.submitForm() })));
        body.push(kit.field("Description", ui.field({ key: "form-description", editor: board.editors.description, multiline: true, placeholder: "Context, constraints, files to look at", minH: 96 })));
        body.push(
            kit.field(
                "Agent",
                ui.select({ key: "form-agent", w: "full", value: f.connector, options: agentOptions, onChange: (ev) => board.pickConnector(ev.value) }),
                cat.connectors.tag === "error" || cat.connectors.tag === "unavailable" ? cat.connectors.message : null
            )
        );
        if (isOpenCode) {
            // A credential is optional here: none keeps OpenCode's own providers, an OpenRouter key runs on that key.
            const none = "__none";
            body.push(
                kit.field(
                    "Credential (optional)",
                    ui.select({
                        key: "form-credential",
                        w: "full",
                        value: f.credentialId === "" ? none : f.credentialId,
                        options: [{ value: none, label: "OpenCode's providers" }].concat(
                            creds.map((c) => ({ value: c.id, label: `${c.label} · OpenRouter${c.status === "active" ? "" : ` · ${c.status}`}` }))
                        ),
                        onChange: (ev) => board.pickCredential(ev.value === none ? "" : ev.value),
                    }),
                    creds.length === 0 && cat.credentials.tag === "ready" ? "Add an OpenRouter API token in Settings > Credentials to run on it." : null
                )
            );
        } else {
            if (creds.length > 0) {
                body.push(
                    kit.field(
                        "Credential",
                        ui.select({
                            key: "form-credential",
                            w: "full",
                            value: f.credentialId,
                            placeholder: "Pick a credential",
                            options: creds.map((c) => ({ value: c.id, label: `${c.label} · ${kit.KIND_LABELS[c.kind] || c.kind}${c.status === "active" ? "" : ` · ${c.status}`}` })),
                            onChange: (ev) => board.pickCredential(ev.value),
                        })
                    )
                );
            } else {
                const loading = cat.credentials.tag === "idle" || cat.credentials.tag === "loading";
                body.push(
                    kit.field(
                        "Credential",
                        ui.row({ w: "full", gap: 8, align: "center" }, [
                            ui.text(loading ? "Loading credentials" : `No ${kit.PROVIDER_LABELS[info && info.provider] || "matching"} credential${info && info.kinds && info.kinds.length ? ` (${info.kinds.map((k) => kit.KIND_LABELS[k]).join(" or ")})` : ""} yet.`, { size: 12, color: "text-weak", wrap: true, grow: 1, shrink: true, minW: 0 }),
                            ui.button({ key: "form-add-cred", text: "Add one", size: "small", onPress: () => { Layout.OpenSettings("credentials"); } }),
                        ])
                    )
                );
            }
        }
        const openRouter = isOpenCode && f.credentialId !== "";
        body.push(
            kit.field(
                openRouter ? "Model (required)" : "Model (optional)",
                ui.field({ key: "form-model", editor: board.editors.model, placeholder: openRouter ? "anthropic/claude-sonnet-4.5" : isOpenCode ? "provider/model, or OpenCode's default" : "The agent's default", mono: true }),
                openRouter ? "An OpenRouter model id." : null
            )
        );
        body.push(
            ui.text(
                isOpenCode ? "Runs OpenCode's agent inside its own worktree." : `Runs with ${label}'s auto-approve flag inside its own worktree.`,
                { size: 12, lineHeight: 17, color: "status-warning", wrap: true }
            )
        );
        if (f.error) {
            body.push(kit.banner("form-error", f.error, "danger"));
        }
        body.push(
            ui.row({ gap: 8 }, [
                ui.button({ key: "form-save", text: edit ? "Save" : "Create card", size: "small", variant: "primary", loading: f.busy, onPress: () => board.submitForm() }),
                ui.button({ key: "form-cancel", text: "Cancel", size: "small", disabled: f.busy, onPress: () => board.closeForm() }),
            ])
        );
        return ui.col({ key: "form-page", w: "full", grow: 1, minH: 0, scrollY: true, gap: 12, px: 16, pb: 16 }, [
            ui.row({ gap: 8, align: "center" }, [
                ui.iconButton({ key: "form-back", icon: "arrow-left", label: "Back", size: "small", onPress: () => board.closeForm() }),
                ui.text(edit ? "Edit card" : "New card", T.title),
            ]),
            ui.col({ w: 520, gap: 12 }, body),
        ]);
    }

    // ── Detail ─────────────────────────────────────────────────────────────────

    function section(title, children) {
        return ui.col({ w: "full", gap: 4 }, [ui.text(title, T.label)].concat(children));
    }

    function logRow(row, d, i) {
        const key = `log-${i}`;
        if (row.kind === "text") {
            return ui.text(row.text, { key, size: 13, lineHeight: 19, color: "text-base", wrap: true, selectable: true });
        }
        if (row.kind === "thinking") {
            return ui.text(row.text, { key, size: 12, lineHeight: 17, color: "text-weaker", wrap: true, selectable: true });
        }
        if (row.kind === "error") {
            return ui.col({ key, w: "full", px: 8, py: 6, radius: 6, fill: "status-danger-bg" }, [
                ui.text(row.text, { size: 12, lineHeight: 17, color: "status-danger-strong", wrap: true, selectable: true }),
            ]);
        }
        if (row.kind === "tool") {
            const lead =
                row.status === "started"
                    ? ui.loader({ size: 12 })
                    : row.status === "failed"
                      ? ui.icon("close", { size: 14, color: "status-danger" })
                      : ui.icon("check-small", { size: 14, color: "status-success" });
            return ui.col({ key, w: "full", gap: 2 }, [
                ui.row({ w: "full", gap: 6, align: "center" }, [
                    lead,
                    ui.text(row.name, { size: 12, weight: "medium", lineHeight: 17, color: row.status === "failed" ? "status-danger" : "text-strong", mono: true }),
                    row.input ? ui.text(row.input, { size: 12, lineHeight: 17, color: "text-weak", mono: true, truncate: true, grow: 1, shrink: true, minW: 0 }) : null,
                ]),
                row.status === "failed" && row.output
                    ? ui.text(row.output, { size: 11, lineHeight: 15, color: "status-danger-strong", mono: true, wrap: true, maxLines: 6, selectable: true, pl: 20 })
                    : null,
            ]);
        }
        if (row.kind === "result") {
            return ui.text(row.ok ? `Finished${row.summary ? `: ${row.summary}` : ""}` : `Failed${row.summary ? `: ${row.summary}` : ""}`, {
                key,
                size: 12,
                weight: "medium",
                lineHeight: 17,
                color: row.ok ? "status-success" : "status-danger-strong",
                wrap: true,
                selectable: true,
            });
        }
        if (row.kind === "usage") {
            return ui.text(row.text, { key, size: 11, lineHeight: 15, color: "text-weaker" });
        }
        if (row.kind === "raw") {
            const n = row.lines.length;
            return ui.collapsible(
                {
                    key: `${key}-${row.key}`,
                    title: `${n} raw output line${n === 1 ? "" : "s"}`,
                    open: Boolean(d.rawOpen[row.key]),
                    ghost: true,
                    size: "small",
                    onToggle: (ev) => board.toggleRaw(row.key, Boolean(ev && ev.open)),
                },
                [ui.text(row.lines.map((l) => (l.stream === "stderr" ? `! ${l.line}` : l.line)).join("\n"), { size: 11, lineHeight: 15, color: "text-weak", mono: true, wrap: true, selectable: true })]
            );
        }
        return null;
    }

    function logPane(card, d) {
        const run = board.latestRun(card);
        const children = [];
        if (run == null) {
            children.push(ui.text("No run yet. Start the card to see the agent's output here.", T.weak));
        } else if (d.rows.length === 0 && d.logMessage === "") {
            children.push(
                d.done || d.shownRunId !== ""
                    ? ui.text("The run has produced no output yet.", T.weak)
                    : ui.row({ gap: 8, align: "center" }, [ui.loader({ size: 14 }), ui.text("Loading the log", T.weak)])
            );
        }
        d.rows.forEach((row, i) => children.push(logRow(row, d, i)));
        if (d.logMessage) {
            children.push(kit.banner("log-error", d.logMessage, "danger"));
        }
        return ui.col({ key: "log-pane", grow: 1, minW: 0, minH: 0, h: "full", gap: 6, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text("Log", T.heading),
                run && run.state === "running" ? ui.loader({ size: 12 }) : null,
                ui.text(d.runId ? `Run ${d.runId}` : "", T.faint),
            ]),
            ui.col({ key: "log-scroll", w: "full", grow: 1, minH: 0, gap: 6, scrollY: true, stickBottom: true }, children),
        ]);
    }

    function runsList(card, d) {
        const runs = card.runs.slice().reverse();
        if (runs.length === 0) {
            return ui.text("No runs yet.", T.weak);
        }
        return ui.col({ w: "full", gap: 2 }, runs.slice(0, 12).map((run) => {
            const first = String(run.prompt || "").split("\n")[0];
            return ui.col(
                {
                    key: `run-${run.id}`,
                    w: "full",
                    gap: 2,
                    px: 6,
                    py: 4,
                    radius: 6,
                    hover: "surface-hover",
                    selected: d.shownRunId === run.id,
                    role: "button",
                    label: `Run ${run.id}`,
                    onPress: () => board.selectRun(run),
                },
                [
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        ui.badge({ text: run.state, variant: kit.runVariant(run.state) }),
                        ui.text(`${kit.connectorLabel(run.connector)} · ${kit.clock(I18n, run.startedAt)}`, { size: 11, color: "text-weak", truncate: true, grow: 1, shrink: true, minW: 0 }),
                    ]),
                    ui.text(first, { size: 11, lineHeight: 15, color: "text-weaker", truncate: true }),
                    run.error ? ui.text(run.error, { size: 11, lineHeight: 15, color: "status-danger-strong", wrap: true, maxLines: 3 }) : null,
                ]
            );
        }));
    }

    function detailPage() {
        const d = state.detail;
        const card = board.findCard(d.cardId);
        if (card == null) {
            return ui.col({ key: "detail-gone", w: "full", grow: 1, center: true, gap: 10 }, [
                ui.text("This card no longer exists.", T.body),
                ui.button({ key: "detail-gone-back", text: "Back to the board", size: "small", onPress: () => board.backToBoard() }),
            ]);
        }
        const running = board.isRunning(card);
        const hasRuns = card.runs.length > 0;
        const busy = d.busy !== "";
        const actions = [
            ui.button({ key: "act-start", text: "Start", size: "small", variant: "primary", loading: d.busy === "start", disabled: running || (busy && d.busy !== "start"), onPress: () => board.start() }),
            ui.button({ key: "act-stop", text: "Stop", icon: "stop", size: "small", loading: d.busy === "stop", disabled: !running || (busy && d.busy !== "stop"), onPress: () => board.stop() }),
            ui.button({ key: "act-folder", text: "Open folder", icon: "folder", size: "small", disabled: !card.worktree, onPress: () => board.openFolder() }),
            ui.button({ key: "act-delete", text: "Delete", icon: "trash", size: "small", variant: "danger", pressed: d.confirmDelete, disabled: busy, onPress: () => board.askDelete() }),
        ];
        const left = [
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.iconButton({ key: "detail-back", icon: "arrow-left", label: "Back to the board", size: "small", onPress: () => board.backToBoard() }),
                ui.text(COLUMNS.find((c) => c.status === card.status).title, T.faint),
                ui.spacer({ grow: 1 }),
                ui.iconButton({ key: "detail-edit", icon: "edit", label: "Edit the card", size: "small", disabled: running || busy, onPress: () => board.openForm("edit", card.id) }),
            ]),
            ui.text(card.title, { size: 15, weight: "medium", lineHeight: 20, color: "text-strong", wrap: true, selectable: true }),
            d.message ? kit.banner("detail-msg", d.message.text, d.message.tone === "danger" ? "danger" : "info") : null,
            ui.row({ w: "full", gap: 6, wrap: true }, actions),
        ];
        if (d.confirmDelete) {
            left.push(
                ui.col({ key: "delete-confirm", w: "full", gap: 8, pad: 10, radius: 6, fill: "status-danger-bg" }, [
                    ui.text(`Delete "${card.title}"? The card and its run history are removed.`, { size: 12, lineHeight: 17, wrap: true }),
                    card.worktree
                        ? ui.checkbox({ key: "delete-worktree", text: "Also remove the worktree", description: "Deletes the folder and its uncommitted changes.", checked: d.removeWorktree, onChange: (ev) => board.setRemoveWorktree(ev.checked) })
                        : null,
                    ui.row({ gap: 8 }, [
                        ui.button({ key: "delete-ok", text: "Delete card", size: "small", variant: "danger", loading: d.busy === "delete", onPress: () => board.confirmDelete() }),
                        ui.button({ key: "delete-no", text: "Cancel", size: "small", onPress: () => board.askDelete() }),
                    ]),
                ])
            );
        }
        left.push(section("Description", [card.description ? ui.text(card.description, { size: 13, lineHeight: 19, wrap: true, selectable: true }) : ui.text("No description.", T.weak)]));
        left.push(
            section("Agent", [
                ui.text(kit.agentLabel(card.agent, credentials()), { size: 13, selectable: true }),
                card.agent.model ? ui.text(card.agent.model, { size: 12, color: "text-weak", mono: true }) : null,
            ])
        );
        left.push(
            section(
                "Worktree",
                card.worktree
                    ? [
                          // The full path is one long unbreakable run; show its last two folders (Open folder has the rest).
                          ui.text(`…/${card.worktree.path.split("/").filter(Boolean).slice(-2).join("/")}`, { size: 11, lineHeight: 15, mono: true, wrap: true }),
                          ui.text(`${card.worktree.branch} (from ${card.worktree.base})`, { size: 11, lineHeight: 15, mono: true, color: "text-weak", wrap: true, selectable: true }),
                      ]
                    : [ui.text("Created when the card starts.", T.weak)]
            )
        );
        if (card.worktree) {
            const diffText = d.diff ? (d.diff.stat.trim() !== "" ? d.diff.stat.trim() : "No changes yet.") : d.diffMessage || "Reading the diff";
            left.push(
                section("Changes", [
                    ui.text(diffText, {
                        size: 11,
                        lineHeight: 15,
                        mono: true,
                        color: d.diffMessage ? "status-danger-strong" : "text-base",
                        wrap: true,
                        selectable: true,
                        maxLines: 14,
                    }),
                ])
            );
        }
        left.push(
            section("Follow up", [
                ui.field({ key: "follow-field", editor: board.editors.follow, multiline: true, placeholder: hasRuns ? "Tell the agent what to do next" : "Start the card first", disabled: !hasRuns || running, minH: 56 }),
                ui.row({}, [ui.button({ key: "act-follow", text: "Send", size: "small", loading: d.busy === "followUp", disabled: !hasRuns || running || (busy && d.busy !== "followUp"), onPress: () => board.followUp() })]),
            ])
        );
        left.push(section("Runs", [runsList(card, d)]));
        return ui.row({ key: "detail-page", w: "full", grow: 1, minH: 0, gap: 12, px: 16, pb: 16 }, [
            ui.col({ key: "detail-left", w: 300, h: "full", minH: 0, gap: 12, scrollY: true, pr: 4 }, left),
            logPane(card, d),
        ]);
    }

    // ── Dialog ─────────────────────────────────────────────────────────────────

    function dialog() {
        const b = state.load.board;
        const header = ui.dialogHeader({
            title: "Board",
            badge: b ? b.baseBranch : undefined,
            description: b ? b.root : state.dir || undefined,
        });
        let page;
        if (state.view === "form" && state.form) {
            page = formPage();
        } else if (state.view === "detail" && state.detail) {
            page = detailPage();
        } else {
            page = boardPage();
        }
        return ui.col({ key: "lever-board", w: "full", h: "full", minH: 0, gap: 8 }, [header, page]);
    }

    return { dialog };
}

module.exports = { create };
