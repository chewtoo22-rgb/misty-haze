/**
 * Misty Haze chat screen (Android WebView bundle).
 * The calls to the Worker are in public/shared/misty-client.js, and the address and token
 * are set in Connection settings (public/shared/misty-connect.js).
 */
const chatMessages = document.getElementById("chat-messages");
const userInput = document.getElementById("user-input");
const sendButton = document.getElementById("send-button");
const typingIndicator = document.getElementById("typing-indicator");

let isProcessing = false;
let request = null;
let sentAt = 0;

userInput.addEventListener("input", function () {
	this.style.height = "auto";
	this.style.height = this.scrollHeight + "px";
});

userInput.addEventListener("keydown", function (e) {
	if (e.key === "Enter" && !e.shiftKey) {
		e.preventDefault();
		sendMessage();
	}
});

sendButton.addEventListener("click", sendMessage);

async function sendMessage() {
	// While Misty is working the send button is a stop button.
	if (isProcessing) {
		if (Date.now() - sentAt > 600) request.abort(); // A double tap on Send is not a stop.
		return;
	}
	const message = userInput.value.trim();
	if (message === "") return;

	isProcessing = true;
	request = new AbortController();
	sentAt = Date.now();
	userInput.disabled = true;
	sendButton.textContent = "Stop";

	addMessageToChat("user", message);
	userInput.value = "";
	userInput.style.height = "auto";
	typingIndicator.classList.add("visible");

	const assistantTextEl = addMessageToChat("assistant", "");
	let answered = false;
	try {
		await MistyClient.ask(MistyConnect.load(), message, {
			signal: request.signal,
			onProgress(progress) {
				typingIndicator.textContent = progress + "…";
			},
			onText(text) {
				answered = true;
				assistantTextEl.textContent = text;
				chatMessages.scrollTop = chatMessages.scrollHeight;
			},
		});
	} catch (error) {
		const note = error.code ? error.message : "Something went wrong in the app. Try again.";
		assistantTextEl.textContent = answered ? assistantTextEl.textContent + "\n\n" + note : note;
		userInput.value = message; // Nothing typed is lost.
		MistyConnect.openFor(error);
	} finally {
		typingIndicator.classList.remove("visible");
		typingIndicator.textContent = "AI is thinking...";
		isProcessing = false;
		userInput.disabled = false;
		sendButton.textContent = "Send";
		if (!document.querySelector("dialog[open]")) userInput.focus();
	}
}

document.getElementById("connection").addEventListener("click", () => MistyConnect.open());

// textContent, not innerHTML: this page can read the saved token, so no message may run as markup.
function addMessageToChat(role, content) {
	const messageEl = document.createElement("div");
	messageEl.className = `message ${role}-message`;
	const textEl = document.createElement("p");
	textEl.textContent = content;
	messageEl.appendChild(textEl);
	chatMessages.appendChild(messageEl);
	chatMessages.scrollTop = chatMessages.scrollHeight;
	return textEl;
}
