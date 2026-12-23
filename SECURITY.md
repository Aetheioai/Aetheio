# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Aetheio, please **do not** open a public issue.

Instead, report it privately using **GitHub Security Advisories**:

1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Include a clear description, reproduction steps, affected version, and potential impact.

We will acknowledge your report as soon as possible and coordinate a fix before public disclosure.

## Security Model

- **Local-first & BYOK:** Conversations, workspace files, and agent transcripts are stored on the user's device. Model requests go directly from the client to the configured AI provider with no Aetheio relay server.
- **API Keys:** Provider and search keys are stored encrypted locally on-device and are never sent to Supabase or analytics.
- **Native Tool Access:** Desktop agent tools (`run_command`, file read/write/edit) operate on user-attached folders or per-chat managed workspaces with path checks and approval prompts for sensitive actions.
