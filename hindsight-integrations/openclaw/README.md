# Hindsight Memory Plugin for OpenClaw

Biomimetic long-term memory for [OpenClaw](https://openclaw.ai) using [Hindsight](https://vectorize.io/hindsight). Automatically captures conversations and intelligently recalls relevant context.

## Quick Start

```bash
# 1. Configure your LLM provider for memory extraction
# Option A: OpenAI
export OPENAI_API_KEY="sk-your-key"

# Option B: Claude Code (no API key needed)
export HINDSIGHT_API_LLM_PROVIDER=claude-code

# Option C: OpenAI Codex (no API key needed)
export HINDSIGHT_API_LLM_PROVIDER=openai-codex

# 2. Install and enable the plugin
openclaw plugins install @vectorize-io/hindsight-openclaw

# 3. Start OpenClaw
openclaw gateway
```

That's it! The plugin will automatically start capturing and recalling memories.

## Architecture

The plugin operates in three layers:

1. **Auto-Recall** — Before each agent turn, relevant memories are retrieved and injected as context
2. **Auto-Retain** — After each conversation, new knowledge is extracted and stored
3. **Session Retention (before_reset hook)** — When a session is cleared (`/new` or `/reset`), the full transcript is flushed to Hindsight before it's wiped

### Session Retention Flow

```
User types /new → before_reset hook fires → messages filtered → transcript retained → session cleared
```

The `before_reset` hook ensures no conversation context is lost between sessions. It:
- Reads all messages from the current session
- Filters out noise (heartbeats, system acks) using `retainFilter.excludePatterns`
- Concatenates the surviving messages into a transcript
- Retains the transcript to Hindsight with metadata (document_id, flush_type, timestamp)

## Configuration

Add to your `~/.openclaw/openclaw.json` under `plugins.entries`:

```json
{
  "hindsight-openclaw": {
    "enabled": true,
    "config": {
      "bankId": "my-agent",
      "hindsightApiUrl": "http://127.0.0.1:8888",
      "dynamicBankId": false,
      "maxRecallTokens": 512,
      "llmProvider": "groq",
      "retainFilter": {
        "minContentLength": 50,
        "excludePatterns": [
          "HEARTBEAT_OK",
          "NO_REPLY"
        ]
      }
    }
  }
}
```

### Config Reference

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `bankId` | string | — | Override bank name (e.g. `"marvin"`). Takes priority over `dynamicBankId` and `bankIdPrefix`. |
| `dynamicBankId` | boolean | `true` | Enable per-channel memory banks (e.g. separate banks for Telegram vs Discord) |
| `bankIdPrefix` | string | — | Prefix for dynamic bank IDs (e.g. `"prod"` → `"prod-slack-C123"`) |
| `bankMission` | string | — | Mission statement for the memory bank (guides what Hindsight remembers) |
| `hindsightApiUrl` | string | — | External Hindsight API URL. When set, skips local daemon management. |
| `hindsightApiToken` | string | — | API token for external Hindsight API authentication |
| `llmProvider` | string | — | LLM provider for memory extraction: `"openai"`, `"anthropic"`, `"groq"`, `"ollama"`, `"gemini"` |
| `llmModel` | string | — | LLM model override (e.g. `"openai/gpt-oss-120b"`) |
| `llmApiKeyEnv` | string | — | Env var name holding the API key (e.g. `"MY_CUSTOM_KEY"`) |
| `maxRecallTokens` | number | `1024` | Max tokens for auto-recall injection per turn |
| `embedPort` | number | — | Port for the embedded Hindsight daemon |
| `embedVersion` | string | `"latest"` | hindsight-embed version |
| `embedPackagePath` | string | — | Local path to hindsight package (for development) |
| `excludeProviders` | string[] | — | Message providers to exclude from recall/retain (e.g. `["telegram"]`) |
| `retainFilter` | object | — | Content filtering for auto-retain (see below) |

### Retain Filter

The `retainFilter` controls what gets stored in long-term memory, both during auto-retain and the `before_reset` session flush.

```json
{
  "retainFilter": {
    "minContentLength": 50,
    "excludePatterns": ["HEARTBEAT_OK", "NO_REPLY", "Read HEARTBEAT.md"]
  }
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `minContentLength` | number | `50` | Skip retaining content shorter than this (characters) |
| `excludePatterns` | string[] | `[]` | Skip messages containing any of these substrings |

#### ⚠️ Important: How excludePatterns Works

Exclude patterns are applied **per-message**, not against the entire transcript. Each message is checked individually — if it matches any pattern, that specific message is filtered out. The remaining messages are then concatenated into the transcript for retention.

**This is the correct behavior.** A previous bug applied patterns against the whole concatenated transcript, which caused entire sessions to be silently dropped if any single message (like a heartbeat ack) matched a pattern.

## Deployment Modes

### Mode 1: Embedded Daemon (Default)

The plugin manages a local Hindsight daemon automatically. No external setup needed.

```json
{
  "config": {
    "llmProvider": "openai"
  }
}
```

### Mode 2: External API

Point the plugin at a running Hindsight instance. The plugin skips daemon management entirely.

```json
{
  "config": {
    "hindsightApiUrl": "http://127.0.0.1:8888",
    "llmProvider": "groq"
  }
}
```

This is useful when:
- You want to run Hindsight as a standalone service (e.g. via launchd/systemd)
- You're using a free LLM provider like Groq
- Multiple tools need to share the same memory bank

### Mode 3: Dynamic Bank IDs

Each channel gets its own memory bank automatically:

```json
{
  "config": {
    "dynamicBankId": true,
    "bankIdPrefix": "prod"
  }
}
```

Results in bank names like `prod-telegram-123456`, `prod-discord-789012`.

## CLI Access

When using external API mode, you can also interact with Hindsight directly:

```bash
# Store a memory
curl -X POST http://localhost:8888/v1/default/banks/my-agent/memories \
  -H 'Content-Type: application/json' \
  -d '{"items": [{"content": "Important fact", "context": "Where I learned it"}]}'

# Search memories
curl -X POST http://localhost:8888/v1/default/banks/my-agent/memories/recall \
  -H 'Content-Type: application/json' \
  -d '{"query": "what do I know about X"}'
```

## Development

To test local changes to the Hindsight package before publishing:

1. Add `embedPackagePath` to your plugin config:
```json
{
  "config": {
    "embedPackagePath": "/path/to/hindsight/hindsight-embed"
  }
}
```

2. The plugin will use `uv run --directory <path> hindsight-embed` instead of `uvx hindsight-embed@latest`

3. After making source changes:
```bash
# Build
cd /path/to/hindsight-integrations/openclaw
npm run build

# Copy to installed location
cp -r dist/* ~/.openclaw/extensions/hindsight-openclaw/dist/
cp src/index.ts ~/.openclaw/extensions/hindsight-openclaw/src/

# Restart OpenClaw
openclaw gateway restart
```

> **Note:** OpenClaw loads extensions from `~/.openclaw/extensions/`, not from the source repo. Committing code alone won't take effect — you must copy built files to the installed location and restart.

## Troubleshooting

### Session transcripts not being retained

1. Check that `before_reset` hook is registered: look for `[Hindsight] Hooks registered (including before_reset)` in gateway logs
2. Verify `retainFilter.excludePatterns` aren't too aggressive — they filter per-message, but if all messages match, nothing gets retained
3. Ensure `minContentLength` isn't set too high — short but meaningful sessions may be skipped

### Plugin not loading after code changes

OpenClaw loads from `~/.openclaw/extensions/<plugin>/`, not the source directory. After changes:
```bash
npm run build
cp dist/* ~/.openclaw/extensions/hindsight-openclaw/dist/
openclaw gateway restart
```

### Lazy re-initialization

If Hindsight isn't running when OpenClaw starts, the plugin will attempt lazy re-initialization every 30 seconds when a memory operation is requested. No manual restart needed — just start Hindsight and wait.

## Links

- [Hindsight Documentation](https://vectorize.io/hindsight)
- [OpenClaw Documentation](https://openclaw.ai)
- [GitHub Repository](https://github.com/vectorize-io/hindsight)

## License

MIT
