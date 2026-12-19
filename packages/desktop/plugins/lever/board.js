// The Board dialog's state and actions: load the board, drag cards between columns, create and
// edit cards, start/stop/follow up, read a run's log, delete. Views are in `board-view.js`; they
// only read `state`. Every server call goes through `rpc.call` and ends in a message, never a throw.

const logModel = require("./log");

const COLUMNS = Object.freeze([
    Object.freeze({ status: "todo", title: "To do" }),
    Object.freeze({ status: "in_progress", title: "In progress" }),
    Object.freeze({ status: "in_review", title: "In review" }),
    Object.freeze({ status: "done", title: "Done" }),
]);

const BOARD_POLL_SECONDS = 4;
const LOG_POLL_SECONDS = 1.5;
const MAX_ENTRIES = 5000;
const SETTLE_TICKS = 3;

function latestRun(card) {
    const runs = card && Array.isArray(card.runs) ? card.runs : [];
    return runs.length > 0 ? runs[runs.length - 1] : null;
}

function isRunning(card) {
    const run = latestRun(card);
    return run != null && run.state === "running";
}

function columnCards(board, status) {
    return board.cards.filter((c) => c.status === status).sort((a, b) => a.order - b.order);
}

// The board as it will look after `card.move`, so a drop lands at once; the server's answer replaces it.
function applyMove(board, id, status, beforeId) {
    const moved = board.cards.find((c) => c.id === id);
    if (!moved) {
        return board;
    }
    const target = columnCards(board, status).filter((c) => c.id !== id);
    let at = beforeId ? target.findIndex((c) => c.id === beforeId) : -1;
    if (at < 0) {
        at = target.length;
    }
    target.splice(at, 0, Object.assign({}, moved, { status }));
    const placed = new Map();
    target.forEach((c, i) => placed.set(c.id, Object.assign({}, c, { order: i })));
    const cards = board.cards.map((c) => placed.get(c.id) || c);
    return Object.assign({}, board, { cards });
}

function create(env) {
    const { ctx, rpc, catalog, changed, Dialog, System, directory } = env;

    const titleEditor = ctx.CreateEditor("");
    const descriptionEditor = ctx.CreateEditor("");
    const modelEditor = ctx.CreateEditor("");
    const followEditor = ctx.CreateEditor("");

    const state = {
        open: false,
        dir: "",
        load: { tag: "idle", attempt: 0, board: null, message: "" },
        banner: "",
        view: "board", // "board" | "form" | "detail"
        form: null,
        detail: null,
        hint: null, // where a dragged card would land: { cardId, placement } or { status }
        pollHandle: null,
    };

    // ── Open / close ───────────────────────────────────────────────────────────

    function open() {
        state.open = true;
        state.dir = directory();
        state.view = "board";
        state.form = null;
        state.detail = null;
        state.banner = "";
        state.hint = null;
        state.load = { tag: state.dir === "" ? "nodir" : "loading", attempt: state.load.attempt, board: null, message: "" };
        Dialog.Open("board");
        changed.Fire();
        catalog.loadConnectors();
        catalog.loadCredentials();
        if (state.dir !== "") {
            loadBoard(false);
        }
    }

    function close() {
        state.open = false;
        state.hint = null;
        stopPolling();
        changed.Fire();
    }

    function stopPolling() {
        if (state.pollHandle != null) {
            task.cancel(state.pollHandle);
            state.pollHandle = null;
        }
    }

    // ── Board ──────────────────────────────────────────────────────────────────

    async function loadBoard(silent) {
        const l = state.load;
        if (state.dir === "") {
            l.tag = "nodir";
            changed.Fire();
            return;
        }
        const attempt = l.attempt + 1;
        l.attempt = attempt;
        if (!silent && l.board == null) {
            l.tag = "loading";
            changed.Fire();
        }
        const res = await rpc.call("board.get", {}, state.dir);
        if (state.load !== l || l.attempt !== attempt || !state.open) {
            return;
        }
        if (res.ok && res.data.board && Array.isArray(res.data.board.cards)) {
            l.board = res.data.board;
            l.tag = "ready";
            l.message = "";
            syncDetail();
        } else if (res.ok) {
            l.message = "The server's answer was not what Lever expects.";
            l.tag = l.board ? "ready" : "error";
        } else {
            l.message = res.message;
            l.tag = res.unavailable ? "unavailable" : l.board ? "ready" : "error";
            if (l.tag === "ready") {
                state.banner = res.message;
            }
        }
        changed.Fire();
        ensurePolling();
    }

    function findCard(id) {
        const board = state.load.board;
        return board ? board.cards.find((c) => c.id === id) || null : null;
    }

    function dismissBanner() {
        state.banner = "";
        changed.Fire();
    }

    function onChanged(payload) {
        if (!state.open) {
            return;
        }
        const board = state.load.board;
        if (payload.root && board && board.root && payload.root !== board.root) {
            return;
        }
        loadBoard(true);
        const d = state.detail;
        if (d && state.view === "detail" && (!payload.cardId || payload.cardId === d.cardId)) {
            fetchLog();
            fetchDiff();
        }
    }

    // ── Drag and drop ──────────────────────────────────────────────────────────

    function setHint(hint) {
        const prior = state.hint;
        const same =
            (prior == null && hint == null) ||
            (prior != null && hint != null && prior.cardId === hint.cardId && prior.status === hint.status && prior.placement === hint.placement);
        if (!same) {
            state.hint = hint;
            changed.Fire();
        }
    }

    function dragOverCard(cardId, ev) {
        if (ev && ev.data !== cardId) {
            setHint({ cardId, placement: ev.placement === "after" ? "after" : "before" });
        }
    }

    function dragOverColumn(status, ev) {
        if (ev) {
            setHint({ status });
        }
    }

    function dropOnCard(targetId, ev) {
        const id = ev && ev.data;
        state.hint = null;
        const board = state.load.board;
        const target = findCard(targetId);
        if (!id || id === targetId || !board || !target) {
            changed.Fire();
            return;
        }
        const siblings = columnCards(board, target.status).filter((c) => c.id !== id);
        let before;
        if (ev.placement === "after") {
            const i = siblings.findIndex((c) => c.id === targetId);
            before = siblings[i + 1] ? siblings[i + 1].id : undefined;
        } else {
            before = targetId;
        }
        moveCard(id, target.status, before);
    }

    function dropOnColumn(status, ev) {
        state.hint = null;
        const id = ev && ev.data;
        if (!id) {
            changed.Fire();
            return;
        }
        moveCard(id, status, undefined);
    }

    function endDrag() {
        setHint(null);
    }

    async function moveCard(id, status, before) {
        const board = state.load.board;
        if (!board || !findCard(id)) {
            changed.Fire();
            return;
        }
        state.banner = "";
        state.load.board = applyMove(board, id, status, before);
        changed.Fire();
        const input = { id, status };
        if (before) {
            input.before = before;
        }
        const res = await rpc.call("card.move", input, state.dir);
        if (!res.ok) {
            state.banner = res.message;
        }
        await loadBoard(true);
    }

    // ── Polling ────────────────────────────────────────────────────────────────

    function detailLive() {
        const d = state.detail;
        if (state.view !== "detail" || d == null) {
            return false;
        }
        const card = findCard(d.cardId);
        if (card && isRunning(card)) {
            return true;
        }
        // A few more looks after the run ends, for the log's tail and the diff.
        return d.follow && d.shownRunId !== "" && !d.done && d.settle < SETTLE_TICKS;
    }

    function ensurePolling() {
        if (state.pollHandle != null || !state.open) {
            return;
        }
        const board = state.load.board;
        const live = detailLive();
        const running = board != null && board.cards.some(isRunning);
        if (!live && !running) {
            return;
        }
        state.pollHandle = task.delay(live ? LOG_POLL_SECONDS : BOARD_POLL_SECONDS, tick);
    }

    async function tick() {
        state.pollHandle = null;
        if (!state.open) {
            return;
        }
        const d = state.detail;
        if (state.view === "detail" && d) {
            d.tick += 1;
            const card = findCard(d.cardId);
            d.settle = card && isRunning(card) ? 0 : d.settle + 1;
            await Promise.all([loadBoard(true), fetchLog(), d.tick % 4 === 0 ? fetchDiff() : null]);
        } else {
            await loadBoard(true);
        }
        ensurePolling();
    }

    // ── Detail ─────────────────────────────────────────────────────────────────

    function newDetail(cardId) {
        return {
            cardId,
            follow: true, // shows the card's latest run, switching when a new one starts
            runId: "", // the run being read, once known
            shownRunId: "",
            gen: 0, // bumps when the log is reset, so a late answer for the old run is dropped
            entries: [],
            rows: [],
            after: -1,
            done: false,
            logBusy: false,
            logMessage: "",
            diff: null,
            diffMessage: "",
            diffBusy: false,
            diffStamp: 0,
            busy: "",
            message: null, // { tone, text }
            confirmDelete: false,
            removeWorktree: false,
            rawOpen: {},
            settle: 0,
            tick: 0,
        };
    }

    function openDetail(cardId) {
        state.view = "detail";
        state.detail = newDetail(cardId);
        state.banner = "";
        followEditor.SetText("");
        changed.Fire();
        syncDetail();
        ensurePolling();
    }

    function backToBoard() {
        state.view = "board";
        state.detail = null;
        state.form = null;
        changed.Fire();
        loadBoard(true);
    }

    function resetLog(d) {
        d.gen += 1;
        d.entries = [];
        d.rows = [];
        d.after = -1;
        d.done = false;
        d.shownRunId = "";
        d.logBusy = false;
        d.logMessage = "";
        d.settle = 0;
    }

    // Called after the board changes: follow a new run, refresh the diff when the card changed.
    function syncDetail() {
        const d = state.detail;
        if (d == null) {
            return;
        }
        const card = findCard(d.cardId);
        if (card == null) {
            return;
        }
        const latest = latestRun(card);
        if (d.follow) {
            if (latest == null) {
                if (d.entries.length > 0 || d.shownRunId !== "") {
                    resetLog(d);
                }
            } else if (latest.id !== d.shownRunId) {
                resetLog(d);
                d.runId = "";
                fetchLog();
            }
        }
        const stamp = card.updatedAt || 0;
        if (card.worktree && stamp !== d.diffStamp) {
            d.diffStamp = stamp;
            fetchDiff();
        }
    }

    async function fetchLog() {
        const d = state.detail;
        if (d == null || d.logBusy) {
            return;
        }
        const card = findCard(d.cardId);
        if (card == null || latestRun(card) == null) {
            return;
        }
        const gen = d.gen;
        d.logBusy = true;
        const input = { id: d.cardId };
        if (d.runId !== "") {
            input.runId = d.runId;
        }
        if (d.after >= 0) {
            input.after = d.after;
        }
        const res = await rpc.call("card.log", input, state.dir);
        if (d.gen !== gen) {
            return;
        }
        d.logBusy = false;
        if (res.ok && res.data && Array.isArray(res.data.entries)) {
            const out = res.data;
            d.runId = out.runId;
            d.shownRunId = out.runId;
            d.done = Boolean(out.done);
            d.logMessage = "";
            if (out.entries.length > 0) {
                d.entries = d.entries.concat(out.entries);
                if (d.entries.length > MAX_ENTRIES) {
                    d.entries = d.entries.slice(d.entries.length - MAX_ENTRIES);
                }
                d.after = d.entries[d.entries.length - 1].seq;
                d.rows = logModel.build(d.entries);
            }
        } else {
            d.logMessage = res.ok ? "The server's log answer was not what Lever expects." : res.message;
        }
        changed.Fire();
    }

    async function fetchDiff() {
        const d = state.detail;
        if (d == null || d.diffBusy) {
            return;
        }
        const card = findCard(d.cardId);
        if (card == null || !card.worktree) {
            return;
        }
        d.diffBusy = true;
        const res = await rpc.call("card.diff", { id: d.cardId }, state.dir);
        d.diffBusy = false;
        if (state.detail !== d) {
            return;
        }
        if (res.ok) {
            d.diff = res.data;
            d.diffMessage = "";
        } else {
            d.diffMessage = res.message;
        }
        changed.Fire();
    }

    function selectRun(run) {
        const d = state.detail;
        const card = d && findCard(d.cardId);
        if (!d || !card) {
            return;
        }
        const latest = latestRun(card);
        d.follow = latest != null && latest.id === run.id;
        resetLog(d);
        d.runId = run.id;
        changed.Fire();
        fetchLog();
        ensurePolling();
    }

    function toggleRaw(key, open) {
        const d = state.detail;
        if (d) {
            d.rawOpen[key] = open;
            changed.Fire();
        }
    }

    async function act(name, call, onOk) {
        const d = state.detail;
        if (d == null || d.busy !== "") {
            return;
        }
        d.busy = name;
        d.message = null;
        changed.Fire();
        const res = await call();
        d.busy = "";
        if (res.ok) {
            if (onOk) {
                onOk(res.data);
            }
        } else {
            d.message = { tone: "danger", text: res.message };
        }
        changed.Fire();
        if (state.detail === d || name === "delete") {
            await loadBoard(true);
        }
        ensurePolling();
    }

    function start() {
        const d = state.detail;
        if (d) {
            act("start", () => rpc.call("card.start", { id: d.cardId }, state.dir), () => {
                d.follow = true;
            });
        }
    }

    function stop() {
        const d = state.detail;
        if (d) {
            act("stop", () => rpc.call("card.stop", { id: d.cardId }, state.dir));
        }
    }

    function followUp() {
        const d = state.detail;
        if (!d) {
            return;
        }
        const prompt = followEditor.Text().trim();
        if (prompt === "") {
            d.message = { tone: "danger", text: "Type what the agent should do next." };
            changed.Fire();
            return;
        }
        act("followUp", () => rpc.call("card.followUp", { id: d.cardId, prompt }, state.dir), () => {
            followEditor.SetText("");
            d.follow = true;
        });
    }

    function askDelete() {
        const d = state.detail;
        if (d) {
            d.confirmDelete = !d.confirmDelete;
            d.removeWorktree = false;
            changed.Fire();
        }
    }

    function setRemoveWorktree(on) {
        const d = state.detail;
        if (d) {
            d.removeWorktree = Boolean(on);
            changed.Fire();
        }
    }

    function confirmDelete() {
        const d = state.detail;
        if (!d) {
            return;
        }
        const removeWorktree = d.removeWorktree;
        act("delete", () => rpc.call("card.delete", { id: d.cardId, removeWorktree }, state.dir), () => {
            state.view = "board";
            state.detail = null;
        });
    }

    function openFolder() {
        const d = state.detail;
        const card = d && findCard(d.cardId);
        if (card && card.worktree) {
            System.Reveal(card.worktree.path);
        }
    }

    // ── Form ───────────────────────────────────────────────────────────────────

    function defaultCredential(connectorId, wanted) {
        const options = catalog.credentialsFor(connectorId);
        if (wanted && options.some((c) => c.id === wanted)) {
            return wanted;
        }
        const active = options.find((c) => c.status === "active");
        const pick = active || options[0];
        return pick ? pick.id : "";
    }

    function openForm(mode, cardId) {
        const card = cardId ? findCard(cardId) : null;
        state.form = {
            mode,
            cardId: cardId || "",
            connector: card ? card.agent.connector : "opencode",
            credentialId: card && card.agent.credentialId ? card.agent.credentialId : "",
            busy: false,
            error: "",
        };
        titleEditor.SetText(card ? card.title : "");
        descriptionEditor.SetText(card ? card.description : "");
        modelEditor.SetText(card && card.agent.model ? card.agent.model : "");
        state.view = "form";
        state.banner = "";
        changed.Fire();
        titleEditor.Focus();
        catalog.loadConnectors();
        catalog.loadCredentials().then(() => {
            const f = state.form;
            if (f && f.connector !== "opencode" && f.credentialId === "") {
                f.credentialId = defaultCredential(f.connector, "");
                changed.Fire();
            }
        });
    }

    function pickConnector(id) {
        const f = state.form;
        if (!f) {
            return;
        }
        f.connector = id;
        f.credentialId = id === "opencode" ? "" : defaultCredential(id, "");
        f.error = "";
        changed.Fire();
    }

    function pickCredential(id) {
        const f = state.form;
        if (f) {
            f.credentialId = id;
            changed.Fire();
        }
    }

    function closeForm() {
        const f = state.form;
        state.form = null;
        if (f && f.mode === "edit" && f.cardId && findCard(f.cardId)) {
            openDetail(f.cardId);
        } else {
            state.view = "board";
            changed.Fire();
        }
    }

    async function submitForm() {
        const f = state.form;
        if (!f || f.busy) {
            return;
        }
        const title = titleEditor.Text().trim();
        if (title === "") {
            f.error = "A card needs a title.";
            changed.Fire();
            return;
        }
        const agent = { connector: f.connector };
        if (f.connector !== "opencode" && f.credentialId === "") {
            f.error = "Pick a credential for this agent, or add one in Settings > Credentials.";
            changed.Fire();
            return;
        }
        if (f.credentialId !== "") {
            agent.credentialId = f.credentialId;
        }
        const model = modelEditor.Text().trim();
        if (f.connector === "opencode" && f.credentialId !== "" && model === "") {
            f.error = "An OpenRouter key needs a model, such as anthropic/claude-sonnet-4.5.";
            changed.Fire();
            return;
        }
        if (model !== "") {
            agent.model = model;
        }
        const description = descriptionEditor.Text();
        f.busy = true;
        f.error = "";
        changed.Fire();
        const res =
            f.mode === "edit"
                ? await rpc.call("card.update", { id: f.cardId, title, description, agent }, state.dir)
                : await rpc.call("card.create", { title, description, agent, status: "todo" }, state.dir);
        f.busy = false;
        if (!res.ok) {
            f.error = res.message;
            changed.Fire();
            return;
        }
        await loadBoard(true);
        if (state.form === f) {
            closeForm();
        }
    }

    return {
        state,
        editors: { title: titleEditor, description: descriptionEditor, model: modelEditor, follow: followEditor },
        open,
        close,
        loadBoard,
        onChanged,
        dismissBanner,
        findCard,
        latestRun,
        isRunning,
        columnCards,
        // drag and drop
        dragOverCard,
        dragOverColumn,
        dropOnCard,
        dropOnColumn,
        endDrag,
        // detail
        openDetail,
        backToBoard,
        selectRun,
        toggleRaw,
        start,
        stop,
        followUp,
        askDelete,
        setRemoveWorktree,
        confirmDelete,
        openFolder,
        // form
        openForm,
        closeForm,
        pickConnector,
        pickCredential,
        submitForm,
        ensurePolling,
    };
}

module.exports = { create, COLUMNS, latestRun, isRunning, columnCards, applyMove };
