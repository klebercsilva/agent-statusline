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
| `5h` | Yellow (Red `< 20%`) | 5-hour quota bucket remaining % + reset countdown (omitted on non-subscription / API-key / metered sessions) |
| `Weekly` | Bright Blue | Weekly quota bucket remaining % (omitted on non-subscription / API-key / metered sessions) |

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

## Development & Tests

Requires Node.js >= 18. Zero external dependencies.

```bash
npm test
```
