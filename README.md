# Misty Haze

> **Live Worker:** `src/worker.js` is the Misty Haze 6.4.0 agent that runs on Cloudflare (a Durable Object per session, D1 memory, Browser Rendering for web search, and Workers AI models `llama-3.3-70b-instruct-fp8-fast`, `gpt-oss-20b` and `qwen2.5-coder-32b-instruct`). Its API lives under `/api/` (`/api/stream`, `/api/message`, `/api/state`, `/api/history`, `/api/control`, `/api/diagnostics`, with `?session=`). Every API call must send `Authorization: Bearer <api_token>`, the Worker's `api_token` secret; calls without it get 401. `?session=` must be 1-64 characters from `A-Z a-z 0-9 _ -` (400 otherwise; a missing or empty `?session=` means the `default` session), request bodies are capped at 1 MiB (413), GET routes (`state`, `history`, `diagnostics`, `telemetry`) and POST routes (`stream`, `message`, `control`) answer other methods with 405, and invalid JSON on `stream`/`message` gets 400. The template chat code in `src/index.ts` is not deployed. D1 schema: `schema.sql`.

## Apps

The web UI (`public/`), the Android app (`android/`) and the Windows app (`windows/`) call the live Worker like this:

| Call | Used for |
| --- | --- |
| `GET /api/state` | **Save and test** in Connection settings |
| `POST /api/stream` with `{"content": "..."}` | Chat. The answer streams back as server-sent events |
| `GET /api/state`, `GET /api/history` | Picking up the answer after a dropped connection. The Worker finishes a mission that nobody is listening to |
| `POST /api/control` with `{"action": "cancel", "runId": "..."}` | The Stop button. `pause` and `resume` work too; a mission that isn't running gets 409 |

All of them need `Authorization: Bearer <api_token>`. Open **Connection settings** in the app once and enter your Worker's address and token. Neither is in the code.

| App | Where the token is kept |
| --- | --- |
| Android | Encrypted with a key held in the Android Keystore |
| Windows | `%LOCALAPPDATA%\MistyHaze\connection.json`, encrypted for your Windows account (DPAPI) |
| Web | This tab only, or the browser's local storage if you tick **Remember on this device** |

Good to know about the answers:

- A busy or silent model is tried again, then another model is tried. If the final step still fails, the finished draft is the answer.
- `truncated: true` in the `done` event means the answer hit the length limit.
- Each session is answered from its own history. Notes from other sessions are passed along separately, labelled as such.
- Web search sends one short phrase (200 characters at most) to DuckDuckGo, or to r.jina.ai if the browser finds nothing. Long messages are never sent whole.

The Worker does not serve the web UI: open `public/index.html` in a browser. The web and Android apps share `public/shared/`. `windows/MistyClient.cs` does the same job for Windows, so change them together.

## Original template notes

A simple, ready-to-deploy chat application template powered by Cloudflare Workers AI. This template provides a clean starting point for building AI chat applications with streaming responses.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cloudflare/templates/tree/main/llm-chat-app-template)

<!-- dash-content-start -->

## Demo

This template demonstrates how to build an AI-powered chat interface using Cloudflare Workers AI with streaming responses. It features:

- Real-time streaming of AI responses using Server-Sent Events (SSE)
- Easy customization of models and system prompts
- Support for AI Gateway integration
- Clean, responsive UI that works on mobile and desktop

## Features

- 💬 Simple and responsive chat interface
- ⚡ Server-Sent Events (SSE) for streaming responses
- 🧠 Powered by Cloudflare Workers AI LLMs
- 🛠️ Built with TypeScript and Cloudflare Workers
- 📱 Mobile-friendly design
- 🔄 Maintains chat history on the client
- 🔎 Built-in Observability logging
<!-- dash-content-end -->

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v18 or newer)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- A Cloudflare account with Workers AI access

### Installation

1. Clone this repository:

   ```bash
   git clone https://github.com/cloudflare/templates.git
   cd templates/llm-chat-app
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Generate Worker type definitions:
   ```bash
   npm run cf-typegen
   ```

### Development

Start a local development server:

```bash
npm run dev
```

This will start a local server at http://localhost:8787.

Note: Using Workers AI accesses your Cloudflare account even during local development, which will incur usage charges.

### Deployment

Deploy to Cloudflare Workers:

```bash
npm run deploy
```

### Monitor

View real-time logs associated with any deployed Worker:

```bash
npm wrangler tail
```

## Project Structure

```
/
├── public/             # Static assets
│   ├── index.html      # Chat UI HTML
│   └── chat.js         # Chat UI frontend script
├── src/
│   ├── index.ts        # Main Worker entry point
│   └── types.ts        # TypeScript type definitions
├── test/               # Test files
├── wrangler.jsonc      # Cloudflare Worker configuration
├── tsconfig.json       # TypeScript configuration
└── README.md           # This documentation
```

## How It Works

### Backend

The backend is built with Cloudflare Workers and uses the Workers AI platform to generate responses. The main components are:

1. **API Endpoint** (`/api/stream`): Accepts POST requests with `{"content": "..."}` and streams responses
2. **Streaming**: Uses Server-Sent Events (SSE) for real-time streaming of AI responses
3. **Workers AI Binding**: Connects to Cloudflare's AI service via the Workers AI binding

### Frontend

The frontend is a simple HTML/CSS/JavaScript application that:

1. Presents a chat interface
2. Sends user messages to the API
3. Processes streaming responses in real-time
4. Maintains chat history on the client side

## Customization

### Changing the Model

To use a different AI model, update the `MODEL_ID` constant in `src/index.ts`. You can find available models in the [Cloudflare Workers AI documentation](https://developers.cloudflare.com/workers-ai/models/).

### Using AI Gateway

The template includes commented code for AI Gateway integration, which provides additional capabilities like rate limiting, caching, and analytics.

To enable AI Gateway:

1. [Create an AI Gateway](https://dash.cloudflare.com/?to=/:account/ai/ai-gateway) in your Cloudflare dashboard
2. Uncomment the gateway configuration in `src/index.ts`
3. Replace `YOUR_GATEWAY_ID` with your actual AI Gateway ID
4. Configure other gateway options as needed:
   - `skipCache`: Set to `true` to bypass gateway caching
   - `cacheTtl`: Set the cache time-to-live in seconds

Learn more about [AI Gateway](https://developers.cloudflare.com/ai-gateway/).

### Modifying the System Prompt

The default system prompt can be changed by updating the `SYSTEM_PROMPT` constant in `src/index.ts`.

### Styling

The UI styling is contained in the `<style>` section of `public/index.html`. You can modify the CSS variables at the top to quickly change the color scheme.

## Resources

- [Cloudflare Workers Documentation](https://developers.cloudflare.com/workers/)
- [Cloudflare Workers AI Documentation](https://developers.cloudflare.com/workers-ai/)
- [Workers AI Models](https://developers.cloudflare.com/workers-ai/models/)
