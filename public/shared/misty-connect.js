/**
 * Where the address and token live, and the Connection settings dialog.
 * Shared by the web UI and the Android app.
 *
 * Android: MainActivity provides window.MistyNative, which keeps the token encrypted with a
 * key held in the Android Keystore. Browsers have nothing like that, so the web UI keeps the
 * token for this tab only, unless the user ticks "Remember on this device".
 */
(function (root) {
	"use strict";

	const KEY = "misty-connection";
	const FORGET = KEY + "-forgotten";
	const native = root.MistyNative;

	const parse = (json) => {
		try {
			const value = JSON.parse(json || "{}") || {};
			return { baseUrl: String(value.baseUrl || ""), token: String(value.token || "") };
		} catch {
			return { baseUrl: "", token: "" };
		}
	};

	function load() {
		if (native) return parse(native.load());
		return parse(sessionStorage.getItem(KEY) || localStorage.getItem(KEY));
	}

	/** Returns false when the device couldn't store it. */
	function save({ baseUrl, token }, remember) {
		const json = JSON.stringify({ baseUrl, token });
		if (native) return native.save(json);
		// One copy only, so that every open tab follows a remembered token when it changes.
		(remember ? localStorage : sessionStorage).setItem(KEY, json);
		(remember ? sessionStorage : localStorage).removeItem(KEY);
		return true;
	}

	/** Removes the token and keeps the address. */
	function forget() {
		const { baseUrl } = load();
		if (native) return save({ baseUrl, token: "" });
		if (localStorage.getItem(KEY) !== null) localStorage.setItem(KEY, JSON.stringify({ baseUrl, token: "" }));
		sessionStorage.removeItem(KEY);
		if (localStorage.getItem(KEY) === null) sessionStorage.setItem(KEY, JSON.stringify({ baseUrl, token: "" }));
		// Tells the other open tabs to drop their own copy.
		localStorage.setItem(FORGET, String(Date.now()));
		localStorage.removeItem(FORGET);
		return true;
	}
	if (!native) {
		root.addEventListener?.("storage", (event) => {
			if (event.key !== FORGET || !event.newValue || sessionStorage.getItem(KEY) === null) return;
			sessionStorage.setItem(KEY, JSON.stringify({ baseUrl: parse(sessionStorage.getItem(KEY)).baseUrl, token: "" }));
		});
	}

	const STYLE = `
.misty-connect{margin:auto;width:min(440px,calc(100vw - 32px));padding:22px;border-radius:18px;border:1px solid var(--line,#e5e7eb);background:var(--panel,#fff);color:var(--text,#1f2937);font:inherit}
.misty-connect::backdrop{background:#0009}
.misty-connect [hidden]{display:none}
.misty-connect h2{margin:0 0 14px;font-size:19px}
.misty-connect label{display:block;margin:0 0 14px;font-size:13px}
.misty-connect input:not([type=checkbox]){display:block;width:100%;margin-top:6px;padding:11px;border-radius:10px;border:1px solid var(--line,#d1d5db);background:var(--bg,#f9fafb);color:inherit;font:inherit;font-size:15px;box-sizing:border-box}
.misty-connect .row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.misty-connect button{padding:10px 15px;border-radius:10px;border:1px solid var(--line,#d1d5db);background:transparent;color:inherit;font:inherit;font-size:14px;cursor:pointer}
.misty-connect button[type=submit]{background:var(--accent,var(--primary-color,#9b7cff));border-color:transparent;color:#090a0f;font-weight:650}
.misty-connect button:disabled{opacity:.5}
.misty-connect .note{min-height:20px;margin:0 0 14px;font-size:13px;line-height:1.5}`;

	let dialog;
	function build() {
		const style = document.createElement("style");
		style.textContent = STYLE;
		document.head.appendChild(style);
		dialog = document.createElement("dialog");
		dialog.className = "misty-connect";
		dialog.setAttribute("aria-labelledby", "misty-connect-title");
		// Fixed markup only: nothing typed or received goes through innerHTML.
		dialog.innerHTML = `<form><h2 id="misty-connect-title">Connection settings</h2>
<label>Misty Haze address<input name="baseUrl" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://misty-haze.your-name.workers.dev"></label>
<label>Token<input name="token" type="password" autocapitalize="off" autocomplete="off" spellcheck="false"></label>
<label class="remember"><input name="remember" type="checkbox"> Remember on this device (only on a device that's yours)</label>
<p class="note" role="status"></p>
<div class="row"><button type="button" name="forget">Forget token</button><button type="button" name="close">Close</button><button type="submit">Save and test</button></div></form>`;
		document.body.appendChild(dialog);

		const form = dialog.querySelector("form");
		const fields = form.elements;
		const note = form.querySelector(".note");
		const submit = form.querySelector("button[type=submit]");
		form.querySelector(".remember").hidden = Boolean(native);

		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			submit.disabled = true;
			note.textContent = "Checking…";
			try {
				const connection = {
					baseUrl: root.MistyClient.normalizeBaseUrl(fields.baseUrl.value),
					token: root.MistyClient.normalizeToken(fields.token.value),
				};
				if (!save(connection, fields.remember.checked)) throw new Error("This device couldn't store the token.");
				fields.baseUrl.value = connection.baseUrl;
				const { version } = await root.MistyClient.checkConnection(connection);
				note.textContent = `Connected to Misty Haze ${version}.`;
			} catch (error) {
				note.textContent = error.message;
			} finally {
				submit.disabled = false;
			}
		});
		fields.forget.addEventListener("click", () => {
			const done = forget();
			fields.token.value = "";
			note.textContent = done ? "Token removed from this device." : "This device couldn't remove the token.";
		});
		fields.close.addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => (fields.token.value = ""));
	}

	function open(message) {
		if (!dialog) build();
		const fields = dialog.querySelector("form").elements;
		const saved = load();
		fields.baseUrl.value = saved.baseUrl;
		fields.token.value = saved.token;
		fields.remember.checked = !native && localStorage.getItem(KEY) !== null;
		dialog.querySelector(".note").textContent = message || "";
		if (!dialog.open) dialog.showModal();
	}

	/** Opens the dialog when an error is one the user fixes there. */
	function openFor(error) {
		if (["no_address", "bad_address", "insecure", "no_token", "bad_token", "refused", "not_misty"].includes(error.code)) {
			open(error.message);
		}
	}

	root.MistyConnect = { load, open, openFor };
})(globalThis);
