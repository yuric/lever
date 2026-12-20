// Lever's desktop UI: the Board dialog and Settings > Credentials, each one click from the titlebar and from
// under the new-session composer.
// The server's `lever` RPC owns all data (`packages/lever/src/contract.ts`); this plugin calls it with
// `Server.RpcAsync("lever", method, input, { directory })` and refetches on `rpc.lever.changed`.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const rpcModule = require("./rpc");
const catalogModule = require("./catalog");
const boardModule = require("./board");
const boardViewModule = require("./board-view");
const credentialsModule = require("./credentials");

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");
    const App = ctx.GetService("App");
    const Dialog = ctx.GetService("Dialog");
    const Menu = ctx.GetService("Menu");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");

    const changed = ctx.CreateSignal();
    const rpc = rpcModule.create(Server);

    // The window's project: the routed session's folder, else the route's, else the composer's.
    // Board methods resolve the repository from it. An empty string means no project is open.
    function directory() {
        const session = Sessions.Routed();
        if (session && session.directory) {
            return session.directory;
        }
        const route = App.Route();
        if (route && route.directory) {
            return route.directory;
        }
        if (Composer.Active()) {
            return Composer.Directory() || "";
        }
        return "";
    }

    const env = { ctx, ui, rpc, changed, Server, Dialog, Menu, Layout, System, I18n, App, directory };
    env.catalog = catalogModule.create(env);
    const board = boardModule.create(env);
    const boardView = boardViewModule.create(env, board);
    const credentials = credentialsModule.create(env);

    // ── Events ─────────────────────────────────────────────────────────────────

    // `rpc.lever.changed` carries `{ scope, root?, cardId?, runId? }`; some hosts nest it in `data` once more.
    Server.OnEvent("rpc.lever.changed").Connect((event) => {
        let payload = event ? event.data : null;
        if (payload && typeof payload === "object" && payload.scope == null && payload.data && typeof payload.data === "object") {
            payload = payload.data;
        }
        if (!payload || typeof payload !== "object") {
            return;
        }
        if (payload.scope === "credentials") {
            if (env.catalog.credentials.tag !== "idle") {
                credentials.refresh();
            }
        } else {
            board.onChanged(payload);
        }
    });

    // A server that comes up again (or another one) has its own board and credentials.
    Server.Connected.Connect((up) => {
        if (!up) {
            return;
        }
        if (env.catalog.credentials.tag !== "idle") {
            credentials.refresh();
        }
        if (board.state.open) {
            board.loadBoard(false);
        }
    });

    ctx.Disposing.Connect(() => {
        board.close();
    });

    // ── Contributions ──────────────────────────────────────────────────────────

    ctx.AddDialog({
        id: "board",
        title: "Board",
        size: "x-large",
        layer: "standard",
        render: (view) => view.Memo("board", changed.Version(), () => boardView.dialog()),
        onDismiss: () => board.close(),
    });

    // Board and Credentials are each one click away: in the titlebar (the sidebar's foot in the
    // Sidebar layout), and labelled under the new-session composer. The slot makes Lever start before
    // the first frame, so its titlebar items no longer arrive a frame late either.
    ctx.AddTitlebarItem({
        id: "board",
        show: () => ({ label: "Board", title: "Open the Lever board", icon: "task", pressed: board.state.open }),
        run: () => board.open(),
    });

    ctx.AddTitlebarItem({
        id: "credentials",
        show: () => ({ label: "Credentials", title: "Open Lever credentials", icon: "lock" }),
        run: () => Layout.OpenSettings("credentials"),
    });

    ctx.AddSlot({
        id: "shortcuts",
        at: "new-session.composer.after",
        render: (view) =>
            view.Memo("shortcuts", 0, () =>
                ui.row({ key: "lever-shortcuts", w: "full", gap: 4, align: "center" }, [
                    ui.button({ key: "lever-open-board", text: "Board", label: "Open the Lever board", help: "Open the Lever board", icon: "task", variant: "ghost-muted", size: "small", onPress: () => board.open() }),
                    ui.button({ key: "lever-open-credentials", text: "Credentials", label: "Open Lever credentials", help: "Open Lever credentials", icon: "lock", variant: "ghost-muted", size: "small", onPress: () => Layout.OpenSettings("credentials") }),
                ]),
            ),
    });

    ctx.AddCommand({
        id: "open-board",
        title: "Lever: Open board",
        description: "The Kanban board of this project's cards, each in its own worktree",
        keywords: "lever board kanban cards worktree agent",
        group: "Lever",
        bind: "mod+shift+k",
        run: () => {
            board.open();
        },
    });

    ctx.AddCommand({
        id: "open-credentials",
        title: "Lever: Credentials",
        description: "Provider logins and API keys that cards run under",
        keywords: "lever credentials login api key subscription usage limits",
        group: "Lever",
        run: () => {
            Layout.OpenSettings("credentials");
        },
    });

    ctx.AddSettingsPage({
        id: "credentials",
        icon: "lock",
        title: "Credentials",
        description: "Provider logins and API keys Lever runs cards under",
        entries: [{ id: "credentials", title: "Credentials", keywords: "lever login api key subscription claude codex gemini antigravity grok usage limits" }],
        render: (view) => view.Memo("credentials", changed.Version(), () => credentials.page()),
    });
});
