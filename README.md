# Local AI

A private desktop workspace for AI models. Run open models on your own computer, or connect any API with your own key, and use them for chat or as an agent that can read and edit files and run commands in a folder you choose.

Works on **macOS, Windows and Linux**. Built with Tauri 2 (Rust) and React.

## History

I started this project in the summer of 2025.

| Version | What it is |
| --- | --- |
| [v1.0](../../tree/v1.0) | The first version: the starting point of the project, a Tauri and React desktop app set up for a local Ollama client. |
| [v2.0](../../tree/v2.0) | The current version: a full local AI workspace with agent mode, chat files, document reading, model downloads and imports, cloud providers, memory management and encrypted storage. |

## What it does

- **Chat** with streaming replies, visible reasoning for thinking models, Markdown, syntax-highlighted code, image and file attachments (text, code, PDF, Word, Excel, PowerPoint, OpenDocument), edit-and-resend, retry, export to Markdown.
- **Agent mode**: the model can list, read, search, write and edit files and run shell commands inside one workspace folder. Three permission levels: ask before changes, auto-accept edits, full auto. File access cannot leave the folder.
- **Chat files**: every chat can have its own file workspace. Open the Files panel to add files, browse and preview them, attach them to a message, or point the chat at an existing folder on your computer. In agent mode a private folder is created for the chat automatically.
- **Web access** (off by default): web search and page reading as tools.
- **Live preview**: HTML and SVG a model writes can be opened in a side panel.
- **Models**
  - Download any model from the Ollama library by name.
  - Search Hugging Face for GGUF models and download a chosen quantization.
  - Import any GGUF file from disk or from a link (Hugging Face, GitHub releases, any URL).
  - See what is loaded in memory and free it with one click.
- **Providers**: Ollama, LM Studio, llama.cpp server, Jan, OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, or any OpenAI-compatible server.
- **Memory and custom instructions** that carry across chats.
- Light and dark themes, chat search, pinning, keyboard shortcuts.

Chats, settings, memory and API keys are stored only on your computer, in the app's data folder, encrypted with AES-256-GCM. The encryption key is kept in the system keychain (macOS Keychain, Windows Credential Manager, or the Secret Service on Linux); if no keychain is available it falls back to a private key file. You can also set an app password in Settings: the key is then protected by that password (Argon2id) and Local AI asks for it every time it opens. A forgotten password cannot be recovered. Files in a chat's workspace folder are ordinary files and are not encrypted. HTML previews written by a model run in a sandbox with no internet access unless you allow it in Settings.

## Requirements

- [Node.js](https://nodejs.org) 20 or newer
- [Rust](https://rustup.rs) 1.88 or newer
- [Ollama](https://ollama.com/download) for local models (optional if you only use API providers)
- Platform build tools:
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
  - **Windows**: Microsoft C++ Build Tools and WebView2 (preinstalled on Windows 11)
  - **Linux** (Debian/Ubuntu): `sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev libayatana-appindicator3-dev librsvg2-dev`

## Run it

```bash
npm install
```

```bash
npm run tauri dev
```

## Build an installer

```bash
npm run tauri build
```

The installer for the platform you are on is written to `src-tauri/target/release/bundle/` (`.dmg`/`.app` on macOS, `.msi`/`.exe` on Windows, `.deb`/`.rpm`/`.AppImage` on Linux). Each platform's installer has to be built on that platform; the included GitHub Actions workflow (`.github/workflows/build.yml`) builds and tests all three.

## Tests

```bash
cd src-tauri && cargo test
```

## Project layout

| Path | What lives there |
| --- | --- |
| `src/lib/providers.ts` | Chat streaming for Ollama, OpenAI-compatible and Anthropic APIs |
| `src/lib/agent.ts` | The agent loop, approvals and system prompt |
| `src/lib/tools.ts` | Tool definitions, permissions and web tools |
| `src/lib/ollama.ts` | Model downloads, Hugging Face search, GGUF import |
| `src/lib/store.ts` | App state and persistence |
| `src/components/` | The interface |
| `src-tauri/src/` | Native side: streaming HTTP, storage, sandboxed file tools, shell, imports |

## License

Released under the [MIT License](LICENSE).
