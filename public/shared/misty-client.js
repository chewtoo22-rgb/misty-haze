/**
 * Talks to the live Misty Haze Worker (src/worker.js). Shared by the web UI and the
 * Android app, which bundles this folder (see android/app/build.gradle.kts).
 *
 *   GET  /api/state   checks the address and token
 *   POST /api/stream  {content} in, server-sent events out
 *
 * Every call carries "Authorization: Bearer <token>". The token is only ever put in that
 * header: never in a URL, a log line or an error message.
 */
(function (root) {
	"use strict";

	const MAX_CONTENT = 12000; // The Worker drops anything past this, so say so instead.
	const IDLE_MS = 45000; // The Worker sends a heartbeat every 8 s while it works.

	class MistyError extends Error {
		constructor(code, message) {
			super(message);
			this.name = "MistyError";
			this.code = code;
		}
	}

	const MESSAGES = {
		no_address: "Add your Misty Haze address in Connection settings first.",
		bad_address: "That address isn't a valid web address.",
		insecure: "Use an https:// address, so your token isn't sent in the clear.",
		no_token: "Add your token in Connection settings first.",
		bad_token: "That token has spaces or characters a token can't have. Paste it again.",
		refused: "Misty Haze refused your token. Check it in Connection settings.",
		not_misty: "That address answered, but it isn't the Misty Haze app. Check it in Connection settings.",
		unreachable: "Couldn't reach Misty Haze. Check your connection and the address.",
		dropped: "The connection dropped before Misty finished. Try again.",
		empty: "Misty sent back an empty answer. Try again.",
		too_long: `That message is too long. The limit is ${MAX_CONTENT} characters.`,
	};
	const fail = (code, message) => new MistyError(code, message || MESSAGES[code]);

	/** Turns what the user typed into an origin such as https://misty-haze.example.workers.dev */
	function normalizeBaseUrl(input) {
		const raw = String(input || "").trim();
		if (!raw) throw fail("no_address");
		let url;
		try {
			url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw);
		} catch {
			throw fail("bad_address");
		}
		const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
		if (url.protocol === "http:" && !local) throw fail("insecure");
		if (url.protocol !== "https:" && url.protocol !== "http:") throw fail("bad_address");
		return url.origin;
	}

	function normalizeToken(input) {
		const token = String(input || "").trim();
		if (!token) throw fail("no_token");
		if (!/^[\x21-\x7e]+$/.test(token)) throw fail("bad_token");
		return token;
	}

	async function call(connection, path, init, expectedType) {
		const base = normalizeBaseUrl(connection && connection.baseUrl);
		const token = normalizeToken(connection && connection.token);
		const headers = { ...(init.headers || {}), authorization: "Bearer " + token };
		let response;
		try {
			response = await fetch(base + path, { ...init, headers, cache: "no-store", redirect: "error" });
		} catch {
			throw fail("unreachable");
		}
		if (response.status === 401) throw fail("refused");
		const type = response.headers.get("content-type") || "";
		if (response.status === 404 || (response.ok && !type.includes(expectedType))) throw fail("not_misty");
		if (!response.ok) throw fail("server", `Misty Haze answered with an error (${response.status}). Try again.`);
		return response;
	}

	/** Checks the address and token without starting a mission. Returns the Worker's version. */
	async function checkConnection(connection) {
		const response = await call(connection, "/api/state", { method: "GET" }, "application/json");
		const state = await response.json().catch(() => null);
		if (!state || !state.version) throw fail("not_misty");
		return { version: String(state.version) };
	}

	/** Pulls complete events out of an SSE buffer. Returns the events and what's left over. */
	function takeEvents(buffer) {
		const events = [];
		let rest = buffer.replace(/\r/g, "");
		let end;
		while ((end = rest.indexOf("\n\n")) !== -1) {
			const data = rest
				.slice(0, end)
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			rest = rest.slice(end + 2);
			try {
				if (data) events.push(JSON.parse(data));
			} catch {
				// Not one of the Worker's events.
			}
		}
		return { events, rest };
	}

	// The Worker has no mode field. It picks specialists from the words in the request, so
	// these openings bring in the coder and the planner.
	const MODE_PREFIX = { code: "Code task: ", agent: "Agent task, plan it step by step: " };

	function progressText(event) {
		if (event.type === "status") return event.message || "Working";
		if (event.type === "research") return event.count ? `Found ${event.count} web results` : "Thinking";
		if (event.type === "browser" && event.status === "loading") return "Reading a web page";
		if (event.type === "mesh") return "Specialists are working";
		if (event.type === "specialist") return "Putting the answer together";
		if (event.type === "stream_start") return "Writing";
		return "";
	}

	/**
	 * Sends one message and resolves with the full answer.
	 * onText gets the whole answer so far; onProgress gets a short status line.
	 */
	async function ask(connection, message, { mode = "chat", onText, onProgress, idleMs = IDLE_MS } = {}) {
		const content = (MODE_PREFIX[mode] || "") + String(message || "").trim();
		if (content.length > MAX_CONTENT) throw fail("too_long");

		const abort = new AbortController();
		let idle = setTimeout(() => abort.abort(), idleMs);
		const response = await call(
			connection,
			"/api/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ content }),
				signal: abort.signal,
			},
			"text/event-stream",
		).catch((error) => {
			clearTimeout(idle);
			throw error;
		});

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		let text = "";
		try {
			while (true) {
				clearTimeout(idle);
				idle = setTimeout(() => abort.abort(), idleMs);
				let chunk;
				try {
					chunk = await reader.read();
				} catch {
					throw fail("dropped");
				}
				if (chunk.done) throw fail("dropped"); // "done" and "error" return or throw below.
				const taken = takeEvents(buffer + decoder.decode(chunk.value, { stream: true }));
				buffer = taken.rest;
				for (const event of taken.events) {
					if (event.type === "token" && typeof event.content === "string") {
						text += event.content;
						if (onText) onText(text);
					} else if (event.type === "done") {
						const full = String(event.response || "") || text;
						if (!full.trim()) throw fail("empty");
						if (onText) onText(full);
						return full;
					} else if (event.type === "error") {
						throw fail("server", "Misty Haze hit an error while answering. Try again.");
					} else if (onProgress) {
						const progress = progressText(event);
						if (progress) onProgress(progress);
					}
				}
			}
		} finally {
			clearTimeout(idle);
			reader.cancel().catch(() => {});
		}
	}

	root.MistyClient = { MistyError, normalizeBaseUrl, normalizeToken, checkConnection, takeEvents, ask };
})(globalThis);
