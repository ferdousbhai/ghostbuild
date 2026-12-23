# GhostBuild (Retired)

> **Deprecated (2026-12-23):** GhostBuild has been shut down and is no longer accepting new accounts, deploys, or MCP connections. This repository stays up as a public archive. Active work now lives at [Omacloud](https://omacloud.computer) and [ferdousbhai.com](https://ferdousbhai.com).

Personal software hosting: one place to store your code and deploy live web apps, using familiar git or remote MCP.

Built for people who already pay for their own AI coding agents (Claude, Codex, Cursor, Gemini, Antigravity) and want one clean home for their projects without wiring up separate git, CI, and cloud accounts or paying AI markup.

Sign in with Google at [ghostbuild.dev](https://ghostbuild.dev), build locally with your AI, and push with git (`main` ships live to `https://<app>.ghostbuild.dev`, other branches get preview URLs). Any language or code-only project saves cleanly with full git history; static HTML, Vite, React, Astro, Vue, Svelte, and `ghostbuild.json` server apps build and deploy automatically. Hosting starts with a 7-day free trial with no card required (1 simple app, 50 MB, 5 deploys/day; pauses automatically at day 7), then Starter $5/mo, Pro $20/mo with DB/storage/KV, or Scale $50/mo.

## For AI coding agents (desktop, web, mobile & Chrome extensions)

- **Remote MCP server (Streamable HTTP, OAuth 2.1 + PKCE + rotating refresh tokens):** `https://ghostbuild.dev/mcp` (also in the [Official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=ghostbuild) as `dev.ghostbuild/mcp` and Anthropic's Claude Connectors directory):
  - **Gemini (web + Android/iOS mobile):** Open [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) → Add custom connector → `https://ghostbuild.dev/mcp` (syncs automatically to the Gemini mobile apps).
  - **Claude (web, mobile, desktop, Chrome & Claude Code):** Settings → Connectors → Add custom connector → `https://ghostbuild.dev/mcp`, or `claude mcp add --transport http ghostbuild https://ghostbuild.dev/mcp`.
  - **Antigravity (desktop & `agy` CLI):** Add `{ "mcpServers": { "ghostbuild": { "url": "https://ghostbuild.dev/mcp" } } }` to `~/.gemini/config/mcp_config.json`.
  - **ChatGPT & Codex:** Add `https://ghostbuild.dev/mcp` in ChatGPT Connectors, or add `[mcp_servers.ghostbuild]` with `url = "https://ghostbuild.dev/mcp"` to `~/.codex/config.toml` and run `codex mcp login ghostbuild`.
  - **Chrome agent extensions:** Paste `https://ghostbuild.dev/mcp` into Claude in Chrome or any MCP-compatible browser extension.
- **CLI + skill:** `curl -fsSL https://ghostbuild.dev/install.sh | bash`
- **Agent Skills CLI (`skills.sh`):** `npx skills add ferdousbhai/ghostbuild --skill ghostbuild`
- **Claude Code Plugin Marketplace:** `/plugin marketplace add ferdousbhai/ghostbuild` then `/plugin install ghostbuild@ghostbuild`
- **Agent reference:** [ghostbuild.dev/llms.txt](https://ghostbuild.dev/llms.txt) and [ghostbuild.dev/cli/SKILL.md](https://ghostbuild.dev/cli/SKILL.md)

## Development

Requirements: Node.js (`.nvmrc`) and pnpm (`packageManager`).

```bash
nvm use
corepack enable
pnpm install --frozen-lockfile
pnpm run validate
```

| Command                       | Purpose                                        |
| ----------------------------- | ---------------------------------------------- |
| `pnpm run validate`           | Run the complete repository validation         |
| `pnpm run build`              | Build the root Worker application              |
| `pnpm run generate:artifacts` | Rebuild the bundled `account-runtime` artifact |
| `pnpm run sbom:production`    | Print a reproducible production SPDX SBOM      |
| `pnpm run ops`                | Report the operational state of production     |

Use [AGENTS.md](AGENTS.md) as the source index, [ARCHITECTURE.md](ARCHITECTURE.md) for runtime and isolation boundaries, and [DEVELOPMENT.md](DEVELOPMENT.md) for contributor workflows.

## Contributing and Security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Report suspected vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

GhostBuild is licensed under the [Apache License 2.0](LICENSE); retained third-party notices are in [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
