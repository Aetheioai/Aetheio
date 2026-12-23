# Contributing to Aetheio

Thank you for your interest in contributing to Aetheio! Contributions of bug fixes, features, documentation, and tests are welcome.

## Getting Started

1. Fork the repository and clone your fork.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Copy `.env.example` to `.env` if you need Supabase auth/profiles locally (optional — local-only mode works without Supabase).
4. Start the app:
   ```bash
   npm run dev        # Web UI dev server (http://localhost:3000)
   npm run tauri:dev  # Windows desktop app (requires Rust + MSVC Build Tools)
   ```

## Before Submitting a Pull Request

Run the relevant checks and make sure they pass:

```bash
npm run lint
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib   # when modifying src-tauri/
```

## Guidelines

- **Keep PRs focused.** Make the smallest change that cleanly solves the issue; avoid unrelated refactors.
- **Protect secrets.** Never commit `.env`, `serviceAccountKey.json`, or API keys. User provider keys belong only in the in-app encrypted vault.
- **Respect local-first design.** Provider requests go directly from the client to the configured provider. Do not introduce relay servers or telemetry that leaks user data or keys.
- **Preserve prompt stability.** Keep system prompt sections deterministic and ordered so provider prompt caching continues to work.
- **Add meaningful tests.** Changes to streaming parsers, tool execution, error handling, or state transitions should include focused tests.
- **Reuse shared helpers.** Route provider calls through the shared BYOK fetch/retry helpers so timeouts, retries, and error messages stay consistent.
- **Preserve mobile/iOS comments.** Keep comments that document iOS keyboard, focus, and mobile layout workarounds when refactoring.

## Reporting Bugs & Suggesting Features

Use the GitHub issue templates to report bugs or propose new features. For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

By contributing to Aetheio, you agree that your contributions will be licensed under the [MIT License](LICENSE).
