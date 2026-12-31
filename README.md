# agent-statusline

Fast, zero-dependency terminal statusline for CLI coding agents (`agy` / Antigravity CLI, Claude Code, Codex, and any agent CLI that pipes session JSON to `stdin`).

![agent-statusline preview](assets/preview.png)

## Color Schema & Layout

| Segment | Color | Source |
| :--- | :--- | :--- |
| `Model` | Cyan | `model.display_name` / `model.id` |
| `Ctx` | Bright Black | `context_window.current_usage` (or `used_percentage * context_window_size`) |
| `Total` | Magenta | `context_window.total_input_tokens + total_output_tokens` |
| `Cost` | Green | `cost.total_usd` / `cost.total_cost_usd` (or exact Antigravity `.db` / LiteLLM-aligned estimate) + `($X.XX today)` across Antigravity, Claude Code & Codex |
| `5h` | Yellow (Red `< 20%`) | 5-hour quota bucket remaining % + reset countdown (subscription sessions only) |
| `Weekly` | Bright Blue | Weekly quota bucket remaining % (subscription sessions only) |
| `Cache` | Yellow (Red `< 20%` or `cold`) | Prompt cache TTL time remaining before cold cache — shown instead of `5h` / `Weekly` on non-subscription / API-key / LiteLLM proxy / metered sessions (5m default, auto-detects 1h ephemeral cache) |

The session cost covers the entire conversation. The `today` total is shared across sessions and resets at local midnight. Each refresh reads today's logs and keeps the highest cost seen for each session. For sessions that started today, a live cost can fill in while the log catches up. For overnight sessions or sessions with an unknown start time, only today's logged usage counts. Idle windows pick up changes on their next refresh.

The shared record lives in `~/.cache/agent-statusline/daily-spend.json` (or under `XDG_CACHE_HOME`). It stores the day, hashed session identifiers and amounts. Sessions need a common cache directory to share totals. If the cache is unavailable, the status line still calculates costs locally.

## Setup

Clone the repository:

```bash
git clone https://github.com/klebercsilva/agent-statusline.git
cd agent-statusline
chmod +x bin/agent-statusline.mjs
```

### Antigravity CLI (`agy`)

Inside `agy`, run:

```text
/statusline /path/to/agent-statusline/bin/agent-statusline.mjs
```

Or add it to `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "/path/to/agent-statusline/bin/agent-statusline.mjs"
  }
}
```

### Claude Code

Add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "/path/to/agent-statusline/bin/agent-statusline.mjs"
  }
}
```

## Pricing Cache

Model rates are fetched automatically from LiteLLM's public `model_prices_and_context_window.json` on first use, stripped down to compact `[in, out, cacheWrite, cacheRead]` tuples for chat models (~30 KB), and cached locally at `~/.cache/agent-statusline/litellm-pricing.json`. Subsequent starts check for upstream changes in the background once every 24 hours via HTTP `ETag` (`If-None-Match`) and update `updatedAt` / model rates only when stripped prices differ.

- Refresh manually: `agent-statusline --refresh-pricing`
- Stay strictly offline: `AGENT_STATUSLINE_NO_PRICING_REFRESH=1`
- Disable daily log scanning and shared spend tracking with `AGENT_STATUSLINE_NO_LOCAL_COSTS=1`
- Override prompt cache TTL (API-cost sessions): `AGENT_STATUSLINE_CACHE_TTL=5m` (accepts seconds, `5m`, `1h`, or `0` / `off` to hide)

## Development & Tests

Requires Node.js >= 18. Zero external dependencies. Antigravity database support requires a runtime with `node:sqlite` available. On older runtimes the suite still tests pricing, rendering, JSONL usage, and the CLI.

```bash
npm test
```
