<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="public/logo-light.svg">
  <img alt="Aetheio logo" src="public/logo-light.svg" width="88" height="88">
</picture>

# Aetheio

**A private, open-source, local-first BYOK AI desktop workspace with a durable coding agent.**

Connect your own API keys, attach local folders, read and edit real files, run PowerShell or Python, and preview apps and documents — all on your own device with zero relay servers.

<p>
  <a href="https://github.com/Aetheioai/aetheio-site/releases/download/agent-harness-v0.32.0/Aetheio.Setup.0.32.0.exe">
    <img src="https://img.shields.io/badge/Download_for_Windows-v0.32.0-111111?style=for-the-badge&logo=windows&logoColor=white" alt="Download Aetheio v0.32.0 for Windows">
  </a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Platform-Windows-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows">
  <img src="https://img.shields.io/badge/Tauri-v2-24C8DB?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/Rust-Agent_Runtime-DEA584?style=flat-square&logo=rust&logoColor=black" alt="Rust Agent Runtime">
</p>

<p>
  <a href="#why-aetheio">Why Aetheio</a> ·
  <a href="#features">Features</a> ·
  <a href="#getting-started">Getting Started</a> ·
  <a href="#tech-stack">Tech Stack</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="#license">License</a>
</p>

</div>

---

## Why Aetheio

- **Local-first & private.** Chats, workspaces, attachments, and durable SQLite agent transcripts stay on your PC. Requests go straight from the client to your configured AI provider — no Aetheio proxy or relay.
- **Bring Your Own Key (BYOK).** Use OpenRouter, Google Gemini, OpenAI, Anthropic, DeepSeek, or up to 10 custom OpenAI-compatible, Anthropic-style, or local endpoints, with 27 one-click templates (SandBase, Groq, Mistral, xAI, Together, Ollama, LM Studio, vLLM, and more). Keys are stored encrypted on-device.
- **Durable coding & file agent.** Powered by a native **Rust Tauri v2** runtime that reads, edits, patches, and searches real files, runs PowerShell/Python commands, manages background processes and a per-chat terminal, drives a headless browser, fans out parallel sub-agents, and previews live apps and documents.
- **Built-in skills & rich output.** Generate PDFs, Word `.docx` reports, Excel `.xlsx` workbooks, 20+ chart types, Mermaid diagrams, KaTeX math, interactive function plots, and geometry canvases.

---

## Features

### Agent & Coding Tools

Every chat turn runs on the **Rust desktop agent runtime** (`src-tauri/src/agent/`), streaming directly from your configured provider and persisting durable per-session transcripts in local SQLite.

| Category | Capabilities |
|---|---|
| **Files & search** | `read_file` (line-sliced reads, auto UTF-16LE/BE decode, UTF-8 BOM stripping, images up to 4 MB), `write_file` (auto-mkdir, append, preserves existing CRLF/UTF-8 BOM), `edit_file` (4-tier matching, `edits[]`, `replace_all`, CRLF/BOM-preserving), `apply_patch` (atomic multi-file patches), `manage_file` (`move`, `copy`, `mkdir`, `delete`), `list_dir`, and `search` (glob & regex/literal) |
| **Shell & processes** | `run_command` (PowerShell 5.1+/7 with UTF-8, full CRLF preservation, `[stderr]` separation, partial output on timeout, 500-line / 12 KB cap, 60 s default and 30 min maximum timeout) and `manage_process` (`list`, repeatable `output` polling, `send_input`, `stop` with process-tree cleanup, up to 40 background processes) |
| **Browser QA** | `browser_action` — interactive headless Edge/Chromium CDP tool (`navigate`, `click`, `type`, `scroll`, `eval`, `console_logs`, `network_errors`, `screenshot`, `close`) with form clear/submit, full-page screenshots, ring-buffered log capture, session recovery, and temp profile cleanup |
| **Sub-agents** | `delegate_task` — fan out 1–10 concurrent workers, each an `explorer` (read-only: `read_file`, `list_dir`, `search`) or a full-capability `general` agent, with a 30-minute budget each, browser access, same-file conflict detection, and a dedicated **Sub-Agent Panel** with live steps and merged reports |
| **MCP client** | Native **stdio** and **Streamable HTTP** MCP client with persistent config (`mcp_servers.json`), secret redaction, `initialize` `instructions` injection, background auto-connect on launch, `Reconnect all`, and per-tool permission gating |
| **Local memory** | `memory_search` — zero-LLM local SQLite FTS5/BM25 search (`agent_memory.db`) plus user-editable per-project memory notes injected in the `SessionStable` prompt layer (no background LLM calls) |
| **Local folders & Git** | Attach local folders or use per-chat managed workspaces, live disk watching, Git branch/diff inspection, **per-file Revert** in Review, and automatic `AGENTS.md` / `CLAUDE.md` / `.aetheio.md` discovery |
| **Bridged & diag tools** | `read_skill`, `read_project_file`, `search_chats`, `web_search`, `web_fetch`, `image_search`, `preview_file`, `screenshot_url`, and `doctor` (the same engine as **Settings → Agent → Agent doctor**) |
| **Safety, limits & undo** | Hard-denied sibling workspace & internal app-data isolation in all modes; `request_review`, `auto`, and full-bypass `turbo` modes; no tool-call, request, or stall caps, plus progress-aware loop protection that stops repeated failures without cutting productive long runs short; per-message SHA-256 checkpoints with **50/session** & **250 MB** pruning; persisted **Undo to this point** and per-file **Revert** |

### Workspace Panel

A resizable side panel that follows the active chat:

- **Launcher** — workspace files, session changes, background processes, file search, and one-click entry points.
- **Review** — session file changes and Git diffs with per-file **Revert** to the session baseline.
- **Terminal** — one reusable shell per chat with live output, process list, and automatic cleanup when a tab closes.
- **Artifacts** — unified viewer for code, Markdown, images, PDFs, Word, Excel, and running `localhost` apps.
- **Sub-agents** — live status, step traces, and final reports for every delegated worker.

### Bring Your Own Key (BYOK)

- **Built-in providers:** OpenRouter, Google Gemini, OpenAI, Anthropic, DeepSeek.
- **Custom providers:** Up to 10 OpenAI-compatible, Anthropic-style, or keyless local endpoints, with 27 one-click templates — **SandBase, xAI, Mistral, Groq, Together, Fireworks, Cerebras, Moonshot, Z.ai, Qwen, MiniMax, Cohere, Perplexity, Nous, NVIDIA, SambaNova, DeepInfra, Baseten, GitHub Models, Vercel AI Gateway, Novita, Hugging Face, SiliconFlow, FortyTwo, Ollama, LM Studio, vLLM** — plus generic `custom:<slug>` endpoints.
- **Composer model picker:** Provider rail, starred models, live model browsing, and quick key paste without leaving the chat.
- **Smart routing:** Key validation on save, per-model capability detection (vision, reasoning, tools), universal reasoning-level selector, automatic retries with fallback routes, and readable error messages.

### Chat & Personalization

- Streaming Markdown with GFM tables, KaTeX math, syntax-highlighted code, GitHub alerts, and foldable reasoning trails.
- **Attachments:** Up to 3 files, 30 MB each (images, PDFs, DOCX, text, audio, video, and arbitrary files) with full-screen lightbox image viewing (zoom up to 800%, pan, gallery navigation).
- **Quotes, pins, steering & queueing:** Quote excerpts for targeted follow-ups, pin chats, **Steer** a running Agent turn live without cancelling (`agent_steer_turn`), **queue follow-ups** that send automatically when the current turn finishes, view subtle inline turn notices & `[stderr]` output, inspect collapsed per-turn metrics (tokens, cache hit %, slowest tools, compactions), and revert files + history via **Undo to this point**.
- **Context management:** Global window presets (128k, 272k, 512k, 1M, or custom 32k–2M with a 272k default), live usage meter, manual **Compact chat now**, and automatic **mid-turn** compaction at 82% of the context window.
- **Settings → Agent:** One-click **`agent_doctor` self-check**, **MCP Servers** manager (stdio / HTTP, Connect/Disconnect, Reconnect all, redacted secrets), and local **Memory** notes editor.
- **Projects:** Keep a standing objective, custom instructions, and local reference files grouped together.
- **Languages & tone:** 15 reply languages, 6 style presets (Professional, Friendly, Candid, Quirky, Efficient, Cynical), tone sliders, and custom instructions.
- **Appearance:** Light (default), dark, and system modes, ready themes, custom accent/background/foreground palettes, UI/code font sizes, copyable/downloadable themes, and reduced-motion support.

### Built-in Skills

Loaded on demand via `read_skill` so full instructions never bloat the context window:

- **Diagrams & Charts** (`charts_diagrams`) — 20 chart types plus Mermaid architecture, sequence, ER, state, and mindmap diagrams.
- **Math Diagrams** (`math_diagrams`) — interactive function plots with sliders, derivatives, roots, and a true-to-scale geometry canvas.
- **PDF Documents** (`pdf_docs`) — reports, posters, certificates, merges, splits, text extraction, and LaTeX math.
- **Word Documents** (`word_docs`) — styled `.docx` reports, assignments, letters, resumes, cover pages, TOCs, complex-script (Bangla) fonts, and equations.
- **Excel Workbooks** (`excel_docs`) — `.xlsx` trackers, budgets, financial models, and dashboards with formulas and charts.
- **Reply Formatting** (`reply_formatting`) — callouts, `compare` / `stats` / `timeline` / `steps` blocks, foldouts, and image grids.
- **Frontend Craft** (`frontend_craft`) — distinctive, finished websites and app UI: design direction, typography, layout, copy, motion, accessibility, and an anti-slop delete pass.

### Web & Image Search

Connect your own key for **Exa** (neural search), **Firecrawl**, or **TinyFish** (keyword, news, and research search). One engine is active at a time and collected results appear under a **Sources** button. **Image search** works out of the box with Wikimedia Commons, plus an optional Pixabay key.

### Privacy, Backup & Optional Auth

- **Local-only mode:** Works fully on-device without creating an account.
- **Optional Supabase auth:** If configured, Supabase stores only auth, profiles, and bug reports — never chats, files, or API keys.
- **Backup & restore:** Export a ZIP backup on logout and restore it on next login.

---

## Getting Started

### Option 1: Download for Windows (Recommended)

Download and run the latest Windows installer:

> **[Download Aetheio v0.32.0 (`Aetheio.Setup.0.32.0.exe`)](https://github.com/Aetheioai/aetheio-site/releases/download/agent-harness-v0.32.0/Aetheio.Setup.0.32.0.exe)**

On first launch, add a provider API key in the setup wizard (or under **Settings → Providers**), pick a model from the composer, and start chatting.

### Option 2: Build from Source

#### Prerequisites

- **Node.js 20+** and **npm**
- **Rust** (`rustc` / `cargo`) and **MSVC C++ Build Tools** (for Tauri desktop builds on Windows)
- An API key from a supported AI provider (entered in the app, not in `.env`)
- *(Optional)* A Supabase project for auth and profiles

#### Install & run

```bash
git clone https://github.com/Aetheioai/Aetheio.git
cd Aetheio
npm install
cp .env.example .env   # optional — leave blank for local-only mode
```

```bash
npm run tauri:dev     # Run the Windows desktop app (Vite + WebView2)
# or
npm run dev           # Run the web UI dev server at http://localhost:3000
```

---

## Environment Variables

Defined in [`.env.example`](.env.example). Only Supabase settings are read by the app; AI provider and search keys are entered inside the app and never belong in `.env`.

| Variable | Purpose |
|---|---|
| `VITE_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase anon / publishable key |
| `VITE_SUPABASE_PUBLISHABLE_KEY` / `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase publishable-key alias |

> [!WARNING]
> Never commit `.env` or `serviceAccountKey.json`.

---

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Sync build version and start Vite on port 3000 |
| `npm run build` | Sync build version and build the web bundle (`dist/`) |
| `npm run lint` | Type-check with `tsc --noEmit` |
| `npm test` | Run the Vitest suite once |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run test:coverage` | Run tests with V8 coverage |
| `npm run tauri:dev` | Run the Tauri desktop app in development |
| `npm run tauri:build -- --bundles nsis` | Bundle Python packages and build the Windows NSIS installer |
| `npm run clean` | Remove `dist/` |
| `npm run clean:rust` | Run `cargo clean` on `src-tauri/` |
| `npm run agent:harness` | Start the real-UI agent harness |
| `npm run agent:harness:cli` | Run the agent harness from the terminal |

### Running Tests

```bash
npm run lint
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| **UI** | React 19, TypeScript 5.8, Tailwind CSS 4, Motion, `lucide-react` |
| **Build** | Vite 6 |
| **State** | Zustand 5 (persisted stores) |
| **Desktop** | Tauri v2 (Rust + WebView2, NSIS installer) |
| **Agent runtime** | Rust (`src-tauri/src/agent/`, SQLite + `reqwest` SSE) |
| **Native tools** | Rust Windows filesystem, Git, and PowerShell (`src-tauri/src/native_*.rs`) |
| **Documents & viz** | `pdfjs-dist`, `docx-preview`, `exceljs`, KaTeX, Mermaid, Recharts |
| **Local storage** | Per-session SQLite, IndexedDB / localForage, localStorage |
| **Optional auth** | Supabase (`@supabase/supabase-js`) |
| **Testing** | Cargo test, Vitest 4 |

---

## Project Structure

```text
Aetheio/
├── src/
│   ├── App.tsx, main.tsx, types.ts, version.ts
│   ├── components/       # Chat, Workspace (Launcher/Review/Terminal/Artifacts/Sub-agents), charts, Settings, markdown, mermaid, ui
│   ├── config/           # Providers, models, capabilities, reasoning levels, skills, search
│   ├── services/         # Desktop agent bridge, workspace drivers, BYOK helpers, backup, Supabase
│   ├── markdown/         # Streaming-safe markdown pipeline
│   ├── store/            # Zustand stores (BYOK, chat, projects, diffs, context, workspace, sub-agent traces)
│   ├── hooks/            # Auth, navigation, theme, chat execution, updates
│   ├── skills/           # On-demand Markdown skill definitions
│   ├── utils/            # Token estimation, parsers, math, error reporting
│   ├── lib/              # Translations, appearance engine, helpers
│   ├── data/             # Changelog data
│   └── test/             # Vitest setup and shared helpers
├── src-tauri/            # Tauri v2 Rust backend (agent runtime, native fs/git/exec, vault)
├── supabase/schema.sql   # Optional auth, profiles, RLS policies, and bug reports schema
├── docs/                 # Agent persistence and sandbox design notes
├── public/               # Icons, brand logos, and version metadata
├── scripts/              # Version sync, Python bundler, admin tooling, and agent harness
└── vite.config.ts
```

---

## Architecture

- **Direct-to-provider:** Built-in and custom providers speak either OpenAI (`/chat/completions`) or Anthropic (Messages) schemas, streamed directly from the Rust runtime over `reqwest` SSE.
- **Unified Rust turn engine:** All turns execute inside `src-tauri/src/agent/`. The TypeScript adapter (`src/services/chat-engine/runTurn.ts`, `tauriAgent.ts`) bridges events, approvals, and bridged tools to React.
- **Dual transcript with sync marker:** The visible chat (IndexedDB, with automatic legacy-to-`guest-local` recovery) and the durable model transcript (per-session SQLite) reconcile before each turn — the user's view always wins, corrupt rows are skipped safely, and interrupted tool calls are repaired automatically.
- **Modular layered prompt engine (`src-tauri/src/agent/prompt/`):** Strict `StaticGlobal` → `SessionStable` → `Dynamic` cache tiers with deterministic sorting and `PromptReport` token metrics. Connecting/disconnecting MCP servers or updating tool instructions stays isolated in the `Dynamic` tail so prefix caching never breaks.
- **Compaction & checkpoints:** Mid-turn auto-compaction triggers at 82% of the resolved window (keeping the last 6 messages verbatim). Content-addressed SHA-256 checkpoints snapshot the workspace before each turn with automatic pruning (50/session, 250 MB global); per-file **Revert** restores the session baseline rather than Git HEAD.
- **Loop protection & timeouts:** A progress-aware tool guard catches repeated identical failures, repeating edit-and-retry cycles, and consecutive duplicate calls while letting productive long runs continue. Commands run up to 30 minutes, bridged tools up to 10 minutes, and sub-agents up to 30 minutes each.
- **Workspace panel & terminal:** Native process output streams to the UI over Tauri events, one reusable PowerShell session is kept per chat, and files, `localhost` apps, and inline artifacts open in a unified viewer.
- **Sub-agent orchestration:** `delegate_task` runs 1–10 explorer/general workers concurrently, streams step traces to the Sub-Agent Panel, flags same-file conflicts, and merges all reports when every worker finishes.
- **Document generation:** Local Python (`python-docx`, `matplotlib`, `pypdf`, `pymupdf`, `typst`, `openpyxl`, `xlsxwriter`) runs through `run_command` with Bangla shaping and vector/high-DPI LaTeX equations.
- **Self-diagnosis & regression suite:** Run `agent_doctor` from **Settings → Agent**, via the `doctor` tool, or run `scripts/agent-harness/regression.ts`.

---

## Optional Backend (Supabase)

[`supabase/schema.sql`](supabase/schema.sql) defines `profiles` (with RLS and `is_admin()`), `banned_emails`, `audit_logs`, `app_config`, and `bug_reports`. Conversations, projects, workspaces, and API keys are **never** stored in Supabase.

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md) before opening a pull request.

## Security

Please report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Aetheio is open-source software licensed under the [MIT License](LICENSE).
