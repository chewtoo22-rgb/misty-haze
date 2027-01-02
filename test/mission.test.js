import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MistyAgentDO } from "../src/worker.js";

// Missions in the agent itself, with a scripted model. Only storage, AI, Browser and D1 are mocked.
const sse = (...events) => new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")).body;
const whole = (...tokens) => sse(...tokens.map((response) => ({ response })), "[DONE]");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stepOf = ({ stream, messages: [{ content }] }) => (stream ? "final" : /synthesis/.test(content) ? "synthesis" : /critic/.test(content) ? "critic" : /You are the (\w+)/.exec(content)[1]);

/** `script` maps a step to what the model does: a function of (attempt, input), a value, or nothing for the default. */
function makeAgent(script = {}, { store = new Map(), env = {}, session = "s1" } = {}) {
	const calls = [];
	const agent = Object.create(MistyAgentDO.prototype);
	Object.assign(agent, {
		ctx: { storage: { get: async (k) => structuredClone(store.get(k)), put: async (k, v) => void store.set(k, structuredClone(v)) } },
		runs: new Map(),
		session,
		live: { status: "idle" },
		env: {
			AI: {
				async run(model, input) {
					const step = stepOf(input);
					const attempt = calls.filter((c) => c.step === step).length;
					calls.push({ step, model, prompt: input.messages.at(-1).content });
					const act = script[step];
					const out = typeof act === "function" ? await act(attempt, input) : act;
					return out ?? (input.stream ? whole("final ", "answer") : { response: step + " text" });
				},
			},
			...env,
		},
	});
	const post = (path, body) => agent.fetch(new Request("https://internal" + path, { method: "POST", body: JSON.stringify(body) }));
	const get = async (path) => (await agent.fetch(new Request("https://internal" + path))).json();
	const ask = async (content) => {
		const text = await (await post("/stream", { content })).text();
		return text.split("\n\n").filter(Boolean).map((e) => JSON.parse(e.slice(6)));
	};
	return { agent, store, calls, post, get, ask, prompt: (step) => calls.find((c) => c.step === step)?.prompt };
}
const fails = () => {
	throw new Error("429: busy");
};

beforeEach(() => {
	for (const m of ["warn", "error"]) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("models that misbehave", () => {
	it("tries a busy model again at every step", async () => {
		const once = (attempt) => (attempt === 0 ? fails() : undefined);
		const { ask, get } = makeAgent({ core: once, synthesis: once, critic: once, final: once });
		expect((await ask("hi")).at(-1)).toMatchObject({ type: "done", response: "final answer" });
		expect((await get("/history")).count).toBe(2);
	}, 15000);

	it("sends the draft when the critic and the final call stay down", async () => {
		const { ask, calls } = makeAgent({ critic: fails, final: fails });
		expect((await ask("hi")).at(-1)).toMatchObject({ type: "done", response: "synthesis text" });
		expect(calls.filter((c) => c.step === "final")).toHaveLength(3);
	}, 15000);

	it("reads the chat completions that gpt-oss sends", async () => {
		const { ask, prompt } = makeAgent({ synthesis: () => ({ choices: [{ message: { content: "THE DRAFT" } }] }) });
		await ask("hi");
		expect(prompt("critic")).toContain("THE DRAFT");
	});

	it("never passes half an answer off as whole", async () => {
		for (const broken of [() => sse({ response: "Take two, but never " }), () => sse({ response: "Take two, but never " }, { error: { message: "capacity" } })]) {
			const { ask } = makeAgent({ final: (attempt) => (attempt === 0 ? broken() : undefined) });
			const events = await ask("hi");
			expect(events.at(-1)).toMatchObject({ type: "done", response: "final answer" });
			expect(events.filter((e) => e.type === "stream_start")).toHaveLength(2);
		}
	}, 15000);

	it("says when the answer hit the length limit, and keeps digits sent as numbers", async () => {
		const { ask } = makeAgent({ final: () => sse({ response: "$" }, { response: 1 }, { response: 0 }, { response: 0 }, { response: "", usage: { completion_tokens: 2200 } }, "[DONE]") });
		expect((await ask("hi")).at(-1)).toMatchObject({ response: "$100", truncated: true });
	});

	it("reports a mission that failed, in the state and on both routes", async () => {
		const { ask, get, post } = makeAgent({ core: fails });
		expect((await ask("hi")).at(-1).type).toBe("error");
		expect((await get("/state")).live.status).toBe("error");
		const r = await post("/message", { content: "hi" });
		expect(r.status).toBe(502);
		expect(r.headers.get("access-control-allow-origin")).toBe("*");
		expect((await r.json()).error).not.toContain("429");
	}, 20000);
});

describe("control and recovery", () => {
	it("cancels while a model is working, also when paused", async () => {
		for (const pauseFirst of [false, true]) {
			const { ask, post, get, calls } = makeAgent({ synthesis: () => sleep(300) });
			const answer = ask("hi");
			await sleep(100);
			if (pauseFirst) await post("/control", { action: "pause" });
			expect((await post("/control", { action: "cancel" })).status).toBe(200);
			expect((await answer).at(-1)).toMatchObject({ type: "done", cancelled: true });
			await sleep(300);
			expect(calls.some((c) => c.step === "critic")).toBe(false);
			expect((await get("/state")).live.status).toBe("cancelled");
			expect((await get("/history")).count).toBe(0);
		}
	});

	it("goes on after a pause", async () => {
		const { ask, post, calls } = makeAgent({ synthesis: () => sleep(50) });
		const answer = ask("hi");
		await sleep(20);
		await post("/control", { action: "pause" });
		await sleep(150);
		expect(calls.some((c) => c.step === "critic")).toBe(false);
		await post("/control", { action: "resume" });
		expect((await answer).at(-1).response).toBe("final answer");
	});

	it("refuses to control a mission that isn't running", async () => {
		const { post, get } = makeAgent();
		expect((await post("/control", { action: "cancel" })).status).toBe(409);
		expect((await get("/state")).live.status).toBe("idle");
	});

	it("marks a mission that a restart cut off", async () => {
		const store = new Map([["live", { status: "working", phase: "thinking", runId: "old" }]]);
		expect((await makeAgent({}, { store }).get("/state")).live.status).toBe("interrupted");
	});

	it("finishes and saves the answer when nobody reads the stream", async () => {
		const { post, get } = makeAgent();
		const r = await post("/stream", { content: "hi" });
		await r.body.cancel();
		await sleep(100);
		expect((await get("/state")).live.status).toBe("complete");
		expect((await get("/history")).history[1].content).toBe("final answer");
	});
});

describe("what the models are given", () => {
	it("each chat gets its own past, and other chats' notes apart from it", async () => {
		const asked = [];
		const MISTY_DB = { prepare: (sql) => ({ bind: (...args) => ({ all: async () => (asked.push([sql, args]), { results: [{ content: "USER: tax" }] }), run: async () => {} }) }) };
		const { ask, calls } = makeAgent({}, { env: { MISTY_DB } });
		await ask("My dog is named Biscuit");
		await ask("Suggest a toy for my dog");
		const last = calls.filter((c) => c.step === "core").at(-1).prompt;
		expect(last).toMatch(/This chat so far: USER: My dog is named Biscuit\nMISTY: final answer\nNotes from other chats[^\n]*: USER: tax/);
		expect(asked[0][1]).toEqual(["s1"]);
	});

	it("leaves room for every specialist", async () => {
		const { ask, prompt } = makeAgent({ core: () => ({ response: "C".repeat(5500) }), planner: () => ({ response: "P".repeat(5500) }), coder: () => ({ response: "THE_FIX" }) });
		await ask("plan a fix for this function");
		expect(prompt("synthesis")).toContain("THE_FIX");
	});

	it("matches whole words when it picks specialists", async () => {
		const team = async (q) => {
			const { ask } = makeAgent();
			return (await ask(q)).find((e) => e.type === "mesh").agents.slice(1).join();
		};
		for (const q of ["Name the capital of France", "My zip code is wrong", "Write a rapid summary of Hamlet", "Which planets have rings?"]) expect(await team(q), q).toBe("");
		expect(await team("Write a Python script")).toBe("coder");
		expect(await team("Plan my week")).toBe("planner");
	});
});

describe("web search", () => {
	const page = (result, ok = true) => new Response(JSON.stringify(ok ? { success: true, result } : { success: false, errors: [{ message: "Rate limit exceeded" }] }), { status: ok ? 200 : 429 });
	const link = (url) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=1`;
	const html = `<a rel="nofollow" class="result__a" href="${link("https://docs.example/a%2Fb?q=1%262")}">Mars <b>moons</b> &amp; more</a><a class="result__snippet" href="#"><b>Mars</b> has two moons.</a>
		<a class="result__a" href="https://duckduckgo.com/y.js?ad=1">An ad</a>`;
	const browserAgent = (quickAction) => makeAgent({}, { env: { BROWSER: { quickAction } } });
	beforeEach(() => vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 503 })));

	it("uses what the browser found, with addresses unchanged", async () => {
		const { ask, prompt } = browserAgent(async (_action, { url }) => page(url.includes("duckduckgo") ? html : "PAGE_TEXT"));
		const found = (await ask("latest news about Mars")).find((e) => e.type === "research").results;
		expect(found).toEqual([{ rank: 1, title: "Mars moons & more", url: "https://docs.example/a%2Fb?q=1%262", snippet: "Mars has two moons." }]);
		expect(prompt("researcher")).toContain("Page: PAGE_TEXT");
	});

	it("doesn't take a refusal for a page", async () => {
		const { ask, prompt } = browserAgent(async (_action, { url }) => page(html, url.includes("duckduckgo")));
		await ask("latest news about Mars");
		expect(prompt("researcher")).not.toContain("Rate limit");
	});

	it("sends out a short phrase, and never a long message", async () => {
		const sent = [];
		const searches = async (message) => {
			sent.length = 0;
			await browserAgent(async (_action, { url }) => (sent.push(new URL(url).searchParams.get("q")), page(""))).ask(message);
			return [...new Set(sent)];
		};
		const letter = "Rewrite this letter about my current symptoms. " + "I feel tired every morning. ".repeat(60);
		expect(await searches(letter)).toEqual([]);
		expect(await searches(letter + "Search for the latest sleep advice.")).toEqual(["the latest sleep advice."]);
		expect(await searches("Can you look up train times to Boston")).toEqual(["train times to Boston"]);
		expect(await searches("What is my current password worth")).toHaveLength(1);
		expect(await searches("Rate my current essay")).toEqual([]);
	});

	it("diagnostics fail when the memories table can't be used", async () => {
		const MISTY_DB = { prepare: (sql) => ({ all: async () => { if (/memories/.test(sql)) throw new Error("no such table: memories"); return { results: [] }; } }) };
		const { agent } = makeAgent({}, { env: { MISTY_DB, AI: { run: async () => ({ response: "MISTY_OK" }) } } });
		const r = await agent.fetch(new Request("https://internal/diagnostics"));
		expect(r.status).toBe(503);
		expect((await r.json()).checks.d1.error).toMatch(/memories/);
	});
});
