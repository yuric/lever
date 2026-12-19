// One place that talks to the server's `lever` RPC (`packages/lever/src/contract.ts`).
// Every call answers `{ ok: true, data }` or `{ ok: false, unavailable, type, message }` and never
// throws, so a handler can show the message inline and a render never sees an exception.

const RPC_ID = "lever";

// What the server's RPC layer answers when no `lever` server plugin is registered for the location.
const UNAVAILABLE_TYPES = ["rpc.unavailable", "rpc.method_not_found"];
const UNAVAILABLE_MESSAGE = "Lever is not available on this server. Run a Lever server to use the board and credentials.";

function isObject(value) {
    return value !== null && typeof value === "object";
}

// The error body is `{ type, message, data?: { detail } }`; tolerate it wrapped in `error` or `data`.
function errorBody(json) {
    if (!isObject(json)) {
        return null;
    }
    const candidates = [json, json.error, json.data];
    for (const candidate of candidates) {
        if (isObject(candidate) && typeof candidate.message === "string") {
            return candidate;
        }
    }
    return null;
}

function detailOf(body) {
    const data = body.data;
    if (isObject(data) && typeof data.detail === "string" && data.detail !== "") {
        return data.detail;
    }
    return "";
}

function failure(res) {
    const body = errorBody(res.json);
    const type = body && typeof body.type === "string" ? body.type : "";
    if (UNAVAILABLE_TYPES.includes(type) || (res.status === 404 && body === null)) {
        return { ok: false, unavailable: true, type, message: UNAVAILABLE_MESSAGE };
    }
    if (body !== null) {
        const detail = detailOf(body);
        const message = detail !== "" && detail !== body.message ? `${body.message}: ${detail}` : body.message;
        return { ok: false, unavailable: false, type, message };
    }
    if (res.status === 0) {
        return { ok: false, unavailable: false, type: "", message: "Could not reach the server." + (res.error ? ` ${res.error}` : "") };
    }
    const text = res.error || (typeof res.text === "string" ? res.text.slice(0, 200) : "");
    return { ok: false, unavailable: false, type, message: text !== "" ? text : `The server answered ${res.status}.` };
}

// A success carries `{ output }`; some hosts wrap the body once more in `data`.
function output(json) {
    if (!isObject(json)) {
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(json, "output")) {
        return json.output;
    }
    if (isObject(json.data) && Object.prototype.hasOwnProperty.call(json.data, "output")) {
        return json.data.output;
    }
    return undefined;
}

function create(Server) {
    /** Calls `lever.<method>`. `directory` is the window's project, which board methods resolve the repository from. */
    async function call(method, input, directory) {
        let res;
        try {
            const options = directory ? { directory } : undefined;
            res = await Server.RpcAsync(RPC_ID, method, input || {}, options);
        } catch (err) {
            return { ok: false, unavailable: false, type: "", message: String(err) };
        }
        if (res == null) {
            return { ok: false, unavailable: false, type: "", message: "The server did not answer." };
        }
        if (!res.ok) {
            return failure(res);
        }
        const data = output(res.json);
        if (data === undefined) {
            return { ok: false, unavailable: false, type: "", message: "The server's answer was empty." };
        }
        return { ok: true, data };
    }
    return { call };
}

module.exports = { create, UNAVAILABLE_MESSAGE };
