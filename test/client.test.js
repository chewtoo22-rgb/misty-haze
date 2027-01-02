import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker, { MistyAgentDO } from "../src/worker.js";
import "../public/shared/misty-client.js";

// Runs the client the web and Android apps share against the real router and agent, so the
// apps and the Worker can't drift apart again. Only storage and the AI model are mocked.
const { ask, checkConnection, normalizeBaseUrl, takeEvents } = globalThis.MistyClient;
const TOKEN = "test-token-0123456789abcdef";
const connection = { baseUrl: "https://misty.example", token: TOKEN };
const realFetch = globalThis.fetch;
let sent;
let prompts;
let modelFails;

beforeEach(() => {
	sent = [];
	prompts = [];
	modelFails = false;
	const store = new Map();
	const agent = Object.create(MistyAgentDO.prototype);
	Object.assign(agent, {
		ctx: {
			storage: {
				get: async (key) => store.get(key),
				put: async (key, value) => void store.set(key, value),
			},
		},
		env: {
			AI: {
				async run(model, { messages, stream }) {
					if (modelFails) throw new Error("model down");
					prompts.push(model);
					if (!stream) return { response: "draft" };
					return new Response('data: {"response":"Hello "}\n\ndata: {"response":"there"}\n\ndata: [DONE]\n\n').body;
				},
			},
		},
		session: "test",
		runs: new Map(),
		live: { status: "idle" },
	});
	const env = { api_token: TOKEN, MISTY_AGENT: { idFromName: (name) => name, get: () => agent } };
	globalThis.fetch = async (url, { method, headers, body }) => {
		sent.push({ url, method, headers, body });
		return worker.fetch(new Request(url, { method, headers, body }), env);
	};
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("shared client against the real Worker", () => {
	it("checks the address and token", async () => {
		expect(await checkConnection(connection)).toEqual({ version: "6.4.0" });
	});

	it("streams an answer from a route the Worker serves, with the token", async () => {
		const updates = [];
		const progress = [];
		const answer = await ask(connection, " hi ", { onText: (t) => updates.push(t), onProgress: (p) => progress.push(p) });
		expect(answer).toBe("Hello there");
		expect(updates).toEqual(["Hello ", "Hello there", "Hello there"]);
		expect(progress).toContain("Writing");
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe("https://misty.example/api/stream");
		expect(sent[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(JSON.parse(sent[0].body)).toEqual({ content: "hi" });
	});

	it("code mode brings in the coder and agent mode the planner", async () => {
		await ask(connection, "sort a list", { mode: "code" });
		expect(prompts.some((model) => model.includes("coder"))).toBe(true);
		const specialists = [];
		await ask(connection, "tidy my files", { mode: "agent", onProgress: (p) => specialists.push(p) });
		expect(specialists.filter((p) => p === "Putting the answer together")).toHaveLength(2);
	});

	it("says when the token is missing, malformed or refused", async () => {
		await expect(ask({ ...connection, token: "" }, "hi")).rejects.toMatchObject({ code: "no_token" });
		await expect(ask({ ...connection, token: "a b" }, "hi")).rejects.toMatchObject({ code: "bad_token" });
		expect(sent).toHaveLength(0);
		const refused = await ask({ ...connection, token: "wrong-token" }, "hi").catch((e) => e);
		expect(refused.code).toBe("refused");
		expect(refused.message).not.toContain("wrong-token");
	});

	it("says when the model fails or the message is too long", async () => {
		modelFails = true;
		await expect(ask(connection, "hi")).rejects.toMatchObject({ code: "server" });
		await expect(ask(connection, "a".repeat(12001))).rejects.toMatchObject({ code: "too_long" });
	});

	it("says when another site answers or the connection drops", async () => {
		globalThis.fetch = async () => new Response("hi", { headers: { "content-type": "text/plain" } });
		await expect(ask(connection, "hi")).rejects.toMatchObject({ code: "not_misty" });
		globalThis.fetch = async () =>
			new Response('data: {"type":"token","content":"par"}\n\n', { headers: { "content-type": "text/event-stream" } });
		await expect(ask(connection, "hi")).rejects.toMatchObject({ code: "dropped" });
		globalThis.fetch = async () => {
			throw new TypeError("offline");
		};
		await expect(ask(connection, "hi")).rejects.toMatchObject({ code: "unreachable" });
	});
});

describe("when the connection drops", () => {
	const events = (...list) =>
		new Response(list.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
	const json = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
	const fast = { pollMs: 5, recoverMs: 2000 };

	it("picks up the answer that the Worker finished", async () => {
		let polls = 0;
		globalThis.fetch = async (url) => {
			if (url.endsWith("/stream")) return events({ type: "status", runId: "r1" }, { type: "token", content: "ha" });
			if (url.endsWith("/state")) {
				if (++polls === 1) throw new TypeError("offline");
				return json({ live: { runId: "r1", status: polls < 4 ? "working" : "complete" } });
			}
			return json({ history: polls < 4 ? [] : [{ runId: "r1", role: "user", content: "q" }, { runId: "r1", role: "assistant", content: "whole" }] });
		};
		const shown = [];
		expect(await ask(connection, "q", { ...fast, onText: (t) => shown.push(t) })).toBe("whole");
		expect(shown).toEqual(["ha", "whole"]);
		expect(polls).toBe(4);
	});

	it("stops looking when the mission failed", async () => {
		globalThis.fetch = async (url) => {
			if (url.endsWith("/stream")) return events({ type: "status", runId: "r1" });
			return json(url.endsWith("/state") ? { live: { runId: "r1", status: "error" } } : { history: [] });
		};
		await expect(ask(connection, "q", fast)).rejects.toMatchObject({ code: "dropped" });
	});

	it("starts the text again when the Worker tries again, and says when an answer hit the limit", async () => {
		globalThis.fetch = async () =>
			events({ type: "stream_start" }, { type: "token", content: "half" }, { type: "stream_start" }, { type: "token", content: "whole" }, { type: "done", response: "whole", truncated: true });
		const shown = [];
		const answer = await ask(connection, "q", { onText: (t) => shown.push(t) });
		expect(shown.slice(0, 2)).toEqual(["half", "whole"]);
		expect(answer).toMatch(/^whole\n\n\(This answer reached its length limit/);
	});

	it("stopping cancels the mission on the Worker", async () => {
		const calls = [];
		globalThis.fetch = async (url, { body, signal }) => {
			calls.push([new URL(url).pathname, body]);
			if (!url.endsWith("/stream")) return json({ ok: true });
			return new Response(
				new ReadableStream({
					start(c) {
						c.enqueue(new TextEncoder().encode('data: {"type":"status","runId":"r9"}\n\n'));
						signal.addEventListener("abort", () => c.error(new Error("aborted")));
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		};
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 30);
		await expect(ask(connection, "q", { signal: stop.signal })).rejects.toMatchObject({ code: "stopped" });
		expect(calls.at(-1)).toEqual(["/api/control", '{"action":"cancel","runId":"r9"}']);
	});
});

describe("address and stream parsing", () => {
	it("cleans up the address and refuses plain http, except on this device", () => {
		expect(normalizeBaseUrl(" misty.example.dev/api/ ")).toBe("https://misty.example.dev");
		expect(normalizeBaseUrl("http://localhost:8787")).toBe("http://localhost:8787");
		expect(() => normalizeBaseUrl("http://misty.example.dev")).toThrow(/https/);
		expect(() => normalizeBaseUrl("ftp://misty.example.dev")).toThrow();
		expect(() => normalizeBaseUrl("")).toThrow();
	});

	it("keeps a half-received event for the next read", () => {
		const first = takeEvents('data: {"type":"token"}\r\n\r\ndata: {"ty');
		expect(first.events).toEqual([{ type: "token" }]);
		expect(takeEvents(first.rest + 'pe":"done"}\n\n').events).toEqual([{ type: "done" }]);
	});
});
