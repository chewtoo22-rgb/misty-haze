import { describe, expect, it } from "vitest";
import worker, { MistyAgentDO } from "../src/worker.js";

const TOKEN = "test-token-0123456789abcdef";

// Mock of the MISTY_AGENT Durable Object namespace. Records which session id
// was asked for and what request reached the stub, and answers 200.
function mockEnv(overrides = {}) {
	const calls = [];
	const env = {
		api_token: TOKEN,
		MISTY_AGENT: {
			idFromName(name) {
				return { name };
			},
			get(id) {
				return {
					async fetch(request) {
						const body =
							request.method === "GET" || request.method === "HEAD"
								? null
								: await request.text();
						calls.push({ id: id.name, url: new URL(request.url), method: request.method, body });
						return new Response("forwarded", { status: 200 });
					},
				};
			},
		},
		...overrides,
	};
	return { env, calls };
}

function req(path, { method = "GET", token, auth, body } = {}) {
	const headers = new Headers();
	if (auth !== undefined) headers.set("authorization", auth);
	else if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
	if (body !== undefined) headers.set("content-type", "application/json");
	return new Request(`https://misty.example${path}`, { method, headers, body });
}

const GATED_PATHS = [
	"/stream",
	"/message",
	"/control",
	"/diagnostics",
	"/state",
	"/history",
	"/agent/state",
	"/api/state",
	"/api/chat",
];

describe("token check (authorized)", () => {
	it("fails closed when the api_token secret is missing", async () => {
		const { env, calls } = mockEnv({ api_token: undefined });
		const res = await worker.fetch(req("/state", { token: TOKEN }), env);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "Unauthorized" });
		expect(calls).toHaveLength(0);
	});

	it("fails closed when the api_token secret is empty", async () => {
		const { env, calls } = mockEnv({ api_token: "" });
		const res = await worker.fetch(req("/state", { auth: "Bearer " }), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("fails closed when the api_token secret is not a string", async () => {
		const { env, calls } = mockEnv({ api_token: 12345 });
		const res = await worker.fetch(req("/state", { token: "12345" }), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("rejects a request with no Authorization header", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/state"), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("rejects a token of the wrong length", async () => {
		const { env, calls } = mockEnv();
		for (const token of [TOKEN.slice(0, -1), TOKEN + "x", "x"]) {
			const res = await worker.fetch(req("/state", { token }), env);
			expect(res.status).toBe(401);
		}
		expect(calls).toHaveLength(0);
	});

	it("rejects a wrong token of the right length", async () => {
		const { env, calls } = mockEnv();
		const wrong = TOKEN.slice(0, -1) + (TOKEN.endsWith("f") ? "e" : "f");
		expect(wrong).toHaveLength(TOKEN.length);
		const res = await worker.fetch(req("/state", { token: wrong }), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("rejects the right token without the Bearer scheme", async () => {
		const { env, calls } = mockEnv();
		for (const auth of [
			TOKEN,
			`Basic ${TOKEN}`,
			`Bearer${TOKEN}`,
			`Bearer ${TOKEN} extra`,
			`Bearer ${TOKEN},Bearer ${TOKEN}`,
			`Token ${TOKEN}`,
		]) {
			const res = await worker.fetch(req("/state", { auth }), env);
			expect(res.status, auth).toBe(401);
		}
		expect(calls).toHaveLength(0);
	});

	it("treats the Bearer scheme name case-insensitively (RFC 9110 11.1)", async () => {
		const { env, calls } = mockEnv();
		for (const auth of [`bearer ${TOKEN}`, `BEARER ${TOKEN}`, `Bearer  ${TOKEN}`]) {
			const res = await worker.fetch(req("/state", { auth }), env);
			expect(res.status, auth).toBe(200);
		}
		expect(calls).toHaveLength(3);
	});

	it("does not accept a token that only differs in case", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/state", { token: TOKEN.toUpperCase() }), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("accepts the right token and forwards to the agent", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/state", { token: TOKEN }), env);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("forwarded");
		expect(calls).toHaveLength(1);
		expect(calls[0].url.pathname).toBe("/state");
	});
});

describe("router", () => {
	for (const path of GATED_PATHS) {
		it(`${path} -> 401 without a token`, async () => {
			const { env, calls } = mockEnv();
			for (const method of ["GET", "POST"]) {
				const res = await worker.fetch(
					req(path, { method, body: method === "POST" ? "{}" : undefined }),
					env,
				);
				expect(res.status).toBe(401);
				expect(res.headers.get("access-control-allow-origin")).toBe("*");
			}
			expect(calls).toHaveLength(0);
		});
	}

	it("OPTIONS -> 204 with CORS headers, no token needed", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/api/chat", { method: "OPTIONS" }), env);
		expect(res.status).toBe(204);
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
		expect(res.headers.get("access-control-allow-methods")).toContain("POST");
		expect(calls).toHaveLength(0);
	});

	it("/ -> plain-text banner, no token needed", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/"), env);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/plain");
		expect(await res.text()).toMatch(/^Misty Haze \d+\.\d+\.\d+ agentic AI online$/);
		expect(calls).toHaveLength(0);
	});

	it("unknown paths get the banner and never reach the agent", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/chat", { method: "POST", body: "{}" }), env);
		expect(res.status).toBe(200);
		expect(await res.text()).toMatch(/agentic AI online/);
		expect(calls).toHaveLength(0);
	});

	// Odd spellings of a gated path must either be gated or get the banner;
	// none may reach the agent without a token.
	it("path tricks never reach the agent without a token", async () => {
		const { env, calls } = mockEnv();
		for (const path of [
			"/api/../state",
			"/api/%2e%2e/state",
			"/x/../history",
			"//api/state",
			"/api%2Fstate",
			"/API/state",
			"/State",
			"/state/",
			"/api",
			"/agent",
			"/telemetry",
			"/chat",
		]) {
			const res = await worker.fetch(req(path, { method: "POST", body: "{}" }), env);
			expect([200, 401], path).toContain(res.status);
			if (res.status === 200) expect(await res.text(), path).toMatch(/agentic AI online/);
		}
		expect(calls).toHaveLength(0);
	});

	// "/api//x/state" once reached the agent as https://x/state, skipping the
	// method check. The path must reach the agent unchanged, host included.
	it("a // after the prefix stays in the path and never becomes a URL host", async () => {
		const { env, calls } = mockEnv();
		for (const [method, path] of [
			["POST", "/api//x/state"],
			["POST", "/agent//h/diagnostics?session=a"],
			["GET", "/api//x/stream"],
			["PUT", "/api//state"],
		]) {
			const res = await worker.fetch(
				req(path, { method, token: TOKEN, body: method === "GET" ? undefined : "{}" }),
				env,
			);
			expect(res.status, path).toBe(200);
		}
		expect(calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`)).toEqual([
			"POST internal//x/state",
			"POST internal//h/diagnostics",
			"GET internal//x/stream",
			"PUT internal//state",
		]);
		expect(calls[1].url.searchParams.get("session")).toBe("a");
	});

	it("strips /agent and /api prefixes before forwarding", async () => {
		const { env, calls } = mockEnv();
		await worker.fetch(req("/agent/history", { token: TOKEN }), env);
		await worker.fetch(req("/api/telemetry", { token: TOKEN }), env);
		expect(calls.map((c) => c.url.pathname)).toEqual(["/history", "/telemetry"]);
	});

	it("uses the session query param for the Durable Object id", async () => {
		const { env, calls } = mockEnv();
		await worker.fetch(req("/state?session=abc", { token: TOKEN }), env);
		await worker.fetch(req("/state", { token: TOKEN }), env);
		expect(calls.map((c) => c.id)).toEqual(["session:abc", "session:default"]);
		expect(calls[0].url.searchParams.get("session")).toBe("abc");
	});

	it("forwards the method and body of a POST", async () => {
		const { env, calls } = mockEnv();
		const payload = JSON.stringify({ content: "hi" });
		await worker.fetch(req("/message", { method: "POST", token: TOKEN, body: payload }), env);
		expect(calls[0].method).toBe("POST");
		expect(calls[0].body).toBe(payload);
	});

	// Current behaviour only. Work item 3 (compat route for the clients) will
	// change what /api/chat does; update this test then.
	it("/api/chat with a token is forwarded to the agent as /chat (no compat route yet)", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(
			req("/api/chat", { method: "POST", token: TOKEN, body: '{"messages":[]}' }),
			env,
		);
		expect(res.status).toBe(200);
		expect(calls[0].url.pathname).toBe("/chat");
	});
});

describe("request checks after the token (methods, session, body size)", () => {
	const GET_ROUTES = ["/state", "/diagnostics", "/history", "/api/telemetry", "/agent/state", "/api/history"];
	const POST_ROUTES = ["/stream", "/message", "/control", "/api/message", "/agent/stream"];

	it("wrong methods on GET routes -> 405 with Allow, agent not called", async () => {
		const { env, calls } = mockEnv();
		for (const path of GET_ROUTES) {
			for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
				const res = await worker.fetch(
					req(path, { method, token: TOKEN, body: method === "DELETE" ? undefined : "{}" }),
					env,
				);
				expect(res.status, `${method} ${path}`).toBe(405);
				expect(res.headers.get("allow")).toBe("GET, HEAD");
				expect(res.headers.get("access-control-allow-origin")).toBe("*");
				expect(await res.json()).toEqual({ error: "Method not allowed" });
			}
		}
		expect(calls).toHaveLength(0);
	});

	it("wrong methods on POST routes -> 405 with Allow: POST", async () => {
		const { env, calls } = mockEnv();
		for (const path of POST_ROUTES) {
			for (const method of ["GET", "PUT", "DELETE"]) {
				const res = await worker.fetch(
					req(path, { method, token: TOKEN, body: method === "PUT" ? "{}" : undefined }),
					env,
				);
				expect(res.status, `${method} ${path}`).toBe(405);
				expect(res.headers.get("allow")).toBe("POST");
			}
		}
		expect(calls).toHaveLength(0);
	});

	it("allowed methods still reach the agent (GET, HEAD, POST)", async () => {
		const { env, calls } = mockEnv();
		expect((await worker.fetch(req("/state", { token: TOKEN }), env)).status).toBe(200);
		expect((await worker.fetch(req("/history", { method: "HEAD", token: TOKEN }), env)).status).toBe(200);
		expect(
			(await worker.fetch(req("/control", { method: "POST", token: TOKEN, body: "{}" }), env)).status,
		).toBe(200);
		expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
			"GET /state",
			"HEAD /history",
			"POST /control",
		]);
	});

	it("the method check runs after the token check", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(req("/state", { method: "DELETE" }), env);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});

	it("accepts plain session names up to 64 characters", async () => {
		const { env, calls } = mockEnv();
		const names = ["a", "Phone_1", "my-session", "x".repeat(64)];
		for (const s of names) {
			const res = await worker.fetch(req(`/state?session=${s}`, { token: TOKEN }), env);
			expect(res.status, s).toBe(200);
		}
		expect(calls.map((c) => c.id)).toEqual(names.map((s) => `session:${s}`));
	});

	it("an empty session param still means the default session", async () => {
		const { env, calls } = mockEnv();
		await worker.fetch(req("/state?session=", { token: TOKEN }), env);
		expect(calls[0].id).toBe("session:default");
	});

	it("rejects long or odd session names with 400, agent not called", async () => {
		const { env, calls } = mockEnv();
		for (const s of [
			"x".repeat(65),
			"x".repeat(5000),
			"a%20b",
			"a/b",
			"..",
			"a.b",
			"session%3Aadmin",
			"%E2%9C%93",
			"a%00",
		]) {
			const res = await worker.fetch(req(`/state?session=${s}`, { token: TOKEN }), env);
			expect(res.status, s).toBe(400);
			expect(await res.json()).toEqual({ error: "Invalid session name" });
		}
		expect(calls).toHaveLength(0);
	});

	it("forwards a body of exactly 1 MiB", async () => {
		const { env, calls } = mockEnv();
		const body = "x".repeat(1048576);
		const res = await worker.fetch(req("/message", { method: "POST", token: TOKEN, body }), env);
		expect(res.status).toBe(200);
		expect(calls[0].body).toHaveLength(1048576);
	});

	it("rejects a body over 1 MiB with 413, agent not called", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(
			req("/message", { method: "POST", token: TOKEN, body: "x".repeat(1048577) }),
			env,
		);
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({ error: "Payload too large" });
		expect(calls).toHaveLength(0);
	});

	it("rejects an oversized Content-Length before reading the body", async () => {
		const { env, calls } = mockEnv();
		let pulled = 0;
		const stream = new ReadableStream({
			pull(controller) {
				pulled++;
				controller.enqueue(new TextEncoder().encode("x"));
				controller.close();
			},
		});
		const headers = new Headers({ authorization: `Bearer ${TOKEN}`, "content-length": "5000000" });
		const res = await worker.fetch(
			new Request("https://misty.example/message", { method: "POST", headers, body: stream }),
			env,
		);
		expect(res.status).toBe(413);
		expect(calls).toHaveLength(0);
		expect(pulled).toBeLessThanOrEqual(1);
	});

	it("caps a streamed body that has no Content-Length", async () => {
		const { env, calls } = mockEnv();
		const chunk = new Uint8Array(256 * 1024).fill(120);
		let sent = 0;
		const stream = new ReadableStream({
			pull(controller) {
				if (sent >= 8) return controller.close();
				sent++;
				controller.enqueue(chunk);
			},
		});
		const headers = new Headers({ authorization: `Bearer ${TOKEN}` });
		const res = await worker.fetch(
			new Request("https://misty.example/message", { method: "POST", headers, body: stream }),
			env,
		);
		expect(res.status).toBe(413);
		expect(calls).toHaveLength(0);
		// Reading stops once the cap is passed: 5 chunks of 256 KiB, not all 8.
		expect(sent).toBeLessThan(8);
	});

	it("does not read the body of a request without a valid token", async () => {
		const { env, calls } = mockEnv();
		const res = await worker.fetch(
			req("/message", { method: "POST", body: "x".repeat(2 * 1048576) }),
			env,
		);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0);
	});
});

// The agent itself, with a fake Durable Object state. Only paths that answer
// before any AI, Browser or D1 call are exercised here.
describe("MistyAgentDO request parsing", () => {
	function makeAgent() {
		const store = new Map();
		const ctx = {
			id: { toString: () => "test-agent" },
			storage: {
				async get(k) {
					return store.get(k);
				},
				async put(k, v) {
					store.set(k, v);
				},
			},
		};
		// The real constructor needs a workerd DurableObjectState, so build the
		// object without it and set the fields the constructor would set.
		const agent = Object.create(MistyAgentDO.prototype);
		Object.assign(agent, {
			ctx,
			env: {},
			session: "test-agent",
			runs: new Map(),
			live: { status: "idle", phase: "idle", progress: 0, active: [], message: "Ready" },
		});
		return agent;
	}
	const post = (path, body) =>
		new Request(`https://internal${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
		});

	for (const path of ["/message", "/stream"]) {
		it(`${path}: invalid JSON -> 400, not 500`, async () => {
			const agent = makeAgent();
			for (const body of ["{bad", "", "not json", '{"content":"hi"', "null", "42", '"text"']) {
				const res = await agent.fetch(post(path, body));
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(await res.json()).toEqual({ error: "Invalid JSON body" });
			}
		});

		it(`${path}: valid JSON without content -> 400 Missing content`, async () => {
			const agent = makeAgent();
			for (const body of ["{}", '{"content":"   "}', "[]"]) {
				const res = await agent.fetch(post(path, body));
				expect(res.status, body).toBe(400);
				expect(await res.json()).toEqual({ error: "Missing content" });
			}
		});
	}

	it("a path that starts with // is not a route (404)", async () => {
		const agent = makeAgent();
		const target = new URL("https://internal");
		target.pathname = "//x/state";
		const res = await agent.fetch(new Request(target.toString(), { method: "POST", body: "{}" }));
		expect(res.status).toBe(404);
	});

	it("/control: invalid JSON or a JSON null body does not throw", async () => {
		const agent = makeAgent();
		for (const body of ["{bad", "null"]) {
			const res = await agent.fetch(post("/control", body));
			expect(res.status, body).toBeLessThan(500);
		}
	});
});
