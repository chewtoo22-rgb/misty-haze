/**
 * Talks to the live Misty Haze Worker (src/worker.js). Shared by the web UI and the
 * Android app, which bundles this folder (see android/app/build.gradle.kts).
 *
 *   GET  /api/state   checks the address and token
 *   POST /api/stream  {content} in, server-sent events out
 *   GET  /api/history picks up an answer that was finished while the connection was down
 *   POST /api/control stops a mission
 *
 * Every call carries "Authorization: Bearer <token>". The token is only ever put in that
 * header: never in a URL, a log line or an error message.
 */
(function (root) {
	"use strict";

	const MAX_CONTENT = 12000; // The Worker drops anything past this, so say so instead.
	const IDLE_MS = 45000; // The Worker sends a heartbeat every 8 s while it works.
	const CHECK_MS = 15000;
	const RECOVER_MS = 120000; // How long to look for the answer after a dropped connection.

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
		stopped: "Stopped.",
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
		const response = await call(connection, "/api/state", { method: "GET", signal: AbortSignal.timeout(CHECK_MS) }, "application/json");
		const state = await response.json().catch((error) => {
			if (error.name === "SyntaxError") return null;
			throw fail("unreachable");
		});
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

	/** The answer to a mission whose connection dropped. The Worker finishes it and keeps it in the history. */
	async function recover(connection, runId, { signal, onProgress, pollMs, recoverMs }) {
		const until = Date.now() + recoverMs;
		const get = async (path) => (await call(connection, path, { method: "GET", signal: AbortSignal.timeout(CHECK_MS) }, "application/json")).json();
		while (Date.now() < until && !signal?.aborted) {
			if (onProgress) onProgress("Connection lost, getting your answer");
			try {
				// The state first: once it says the mission is over, the history is complete.
				const { live } = await get("/api/state");
				const { history } = await get("/api/history");
				const answer = history.find((m) => m.runId === runId && m.role === "assistant");
				if (answer) return answer.content;
				if (live.runId !== runId || !["working", "paused"].includes(live.status)) return "";
			} catch (error) {
				if (error.code === "refused" || error.code === "not_misty") return "";
				// Still offline.
			}
			await sleep(pollMs);
		}
		return "";
	}

	/**
	 * Sends one message and resolves with the full answer.
	 * onText gets the whole answer so far; onProgress gets a short status line. Aborting `signal` stops the mission.
	 */
	async function ask(connection, message, { mode = "chat", onText, onProgress, signal, idleMs = IDLE_MS, pollMs = 3000, recoverMs = RECOVER_MS } = {}) {
		const content = (MODE_PREFIX[mode] || "") + String(message || "").trim();
		if (content.length > MAX_CONTENT) throw fail("too_long");

		const abort = new AbortController();
		const stop = () => abort.abort();
		signal?.addEventListener("abort", stop);
		let runId = "";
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
			signal?.removeEventListener("abort", stop);
			throw signal?.aborted ? fail("stopped") : error;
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
					runId = event.runId || runId;
					if (event.type === "token" && typeof event.content === "string") {
						text += event.content;
						if (onText) onText(text);
					} else if (event.type === "done") {
						let full = String(event.response || "") || text;
						if (!full.trim()) throw fail("empty");
						if (event.truncated) full += "\n\n(This answer reached its length limit. Ask Misty to continue.)";
						if (onText) onText(full);
						return full;
					} else if (event.type === "error") {
						throw fail("server", "Misty Haze hit an error while answering. Try again.");
					} else {
						if (event.type === "stream_start") text = ""; // A new try starts from the top.
						const progress = progressText(event);
						if (progress && onProgress) onProgress(progress);
					}
				}
			}
		} catch (error) {
			if (signal?.aborted) {
				const body = JSON.stringify({ action: "cancel", runId });
				const headers = { "content-type": "application/json" };
				if (runId) await call(connection, "/api/control", { method: "POST", headers, body, signal: AbortSignal.timeout(CHECK_MS) }, "application/json").catch(() => {});
				throw fail("stopped");
			}
			const answer = error.code === "dropped" && runId ? await recover(connection, runId, { signal, onProgress, pollMs, recoverMs }) : "";
			if (signal?.aborted) throw fail("stopped");
			if (!answer) throw error;
			if (onText) onText(answer);
			return answer;
		} finally {
			signal?.removeEventListener("abort", stop);
			clearTimeout(idle);
			reader.cancel().catch(() => {});
		}
	}

	root.MistyClient = { MistyError, normalizeBaseUrl, normalizeToken, checkConnection, takeEvents, ask };
})(globalThis);
