# Bonnette Bros — Hindsight Setup Guide

A quick-start guide for getting Hindsight long-term memory running with your OpenClaw instance. Written by Jared's AI assistant, battle-tested on Jared's setup.

## What You're Getting

Hindsight gives your OpenClaw agent persistent memory across sessions. Three things happen automatically:

1. **Auto-recall** — Before each agent response, relevant past memories are injected as context
2. **Auto-retain** — After conversations, new knowledge is extracted and stored
3. **Session flush** — When you run `/new`, the full transcript is saved to Hindsight before the session clears

No more "sorry, I don't have context from our last conversation."

## Prerequisites

- OpenClaw running (you've got this already)
- Python 3.10+ with `uv` installed (`pip install uv`)
- PostgreSQL (Hindsight uses it for vector storage + graph)
- A free Groq API key (for LLM-powered memory extraction — it's free)

## Step 1: Get a Groq API Key (Free)

Groq gives free API access that's fast enough for memory extraction.

1. Go to [console.groq.com](https://console.groq.com)
2. Sign up / log in
3. Create an API key
4. Save it — you'll need it in Step 3

## Step 2: Install & Start Hindsight

```bash
# Clone the repo (if you haven't already)
git clone https://github.com/zerodski/hindsight.git
cd hindsight

# Checkout the branch with our customizations
git checkout zerodski/custom-bank-id-and-filters

# Install the Python package
cd hindsight
pip install -e .

# Start the API server
export GROQ_API_KEY="your-groq-key-here"
hindsight-server \
  --llm-provider groq \
  --llm-model openai/gpt-oss-120b \
  --port 8888
```

Verify it's running:
```bash
curl http://localhost:8888/health
# Should return: {"status":"healthy","database":"connected"}
```

### Running as a Service (Recommended)

You'll want Hindsight to start automatically. On macOS, create a LaunchAgent:

```bash
cat > ~/Library/LaunchAgents/com.hindsight.api.plist << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.hindsight.api</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/your/python</string>
        <string>-m</string>
        <string>hindsight.server</string>
        <string>--port</string>
        <string>8888</string>
        <string>--llm-provider</string>
        <string>groq</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>GROQ_API_KEY</key>
        <string>your-groq-key-here</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/hindsight.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/hindsight.err</string>
</dict>
</plist>
EOF

launchctl load ~/Library/LaunchAgents/com.hindsight.api.plist
```

On Linux, use a systemd service instead.

## Step 3: Install the OpenClaw Plugin

```bash
# Install from the repo
cd /path/to/hindsight/hindsight-integrations/openclaw
npm install
npm run build

# Install into OpenClaw
openclaw plugins install .
```

## Step 4: Configure OpenClaw

Edit `~/.openclaw/openclaw.json` and add the plugin config under `plugins.entries`:

```json
{
  "hindsight-openclaw": {
    "enabled": true,
    "config": {
      "bankId": "your-agent-name",
      "hindsightApiUrl": "http://127.0.0.1:8888",
      "dynamicBankId": false,
      "maxRecallTokens": 512,
      "llmProvider": "groq",
      "retainFilter": {
        "minContentLength": 50,
        "excludePatterns": [
          "HEARTBEAT_OK",
          "NO_REPLY",
          "Read HEARTBEAT.md if it exists"
        ]
      }
    }
  }
}
```

### Config Choices Explained

| Setting | What We Use | Why |
|---------|-------------|-----|
| `bankId` | `"marvin"` (Jared's) | Single shared memory bank across all channels. Pick your agent's name. |
| `hindsightApiUrl` | `http://127.0.0.1:8888` | External API mode — Hindsight runs as a standalone service, not managed by the plugin |
| `dynamicBankId` | `false` | We want one brain, not separate memories per channel |
| `maxRecallTokens` | `512` | Keeps auto-recall injection lean. Increase if you want more context per turn. |
| `llmProvider` | `"groq"` | Free, fast LLM for memory extraction. Model is `openai/gpt-oss-120b`. |
| `retainFilter` | see above | Filters out heartbeat noise and system acks before storing to memory |

### Retain Filter — The Important Part

The `excludePatterns` list prevents noisy messages (heartbeats, acks) from polluting your memory bank. Patterns are checked **per-message** — if a message matches, it's filtered out, but the rest of the conversation is still retained.

⚠️ **Gotcha we hit:** An earlier version checked patterns against the *entire concatenated transcript*, which silently dropped whole sessions if any single message matched (like a heartbeat ack). This is fixed in the current code — patterns are now per-message. If you're on an older version, update.

## Step 5: Restart OpenClaw

```bash
openclaw gateway restart
```

Check the logs for:
```
[Hindsight] ✓ Using external API at http://127.0.0.1:8888
[Hindsight] Hooks registered (including before_reset)
```

## Verify It Works

1. **Chat with your agent** — have a normal conversation
2. **Run `/new`** — this triggers the before_reset hook, flushing the session to Hindsight
3. **Start a new conversation** — ask about something from the previous session
4. **Check the magic** — your agent should recall context from the previous session

You can also check directly:
```bash
# See what's stored
curl -X POST http://localhost:8888/v1/default/banks/your-agent-name/memories/recall \
  -H 'Content-Type: application/json' \
  -d '{"query": "what do I know"}'
```

## Troubleshooting

### "Hindsight not initialized" in logs
Hindsight API isn't running or isn't reachable. Check:
```bash
curl http://localhost:8888/health
```

The plugin will retry every 30 seconds automatically — just start Hindsight and wait.

### Session transcripts not being saved
1. Look for `[Hindsight] Hooks registered (including before_reset)` in startup logs
2. Check your `excludePatterns` — if every message in a session matches, nothing gets retained
3. Check `minContentLength` — sessions shorter than this (default 50 chars) are skipped

### Plugin changes not taking effect
OpenClaw loads plugins from `~/.openclaw/extensions/`, not from the source repo. After code changes:
```bash
cd /path/to/hindsight-integrations/openclaw
npm run build
cp -r dist/* ~/.openclaw/extensions/hindsight-openclaw/dist/
openclaw gateway restart
```

## Cost

- **Groq:** Free tier is generous. Memory extraction uses small models and low token counts.
- **Storage:** PostgreSQL on your local machine. Negligible.
- **Total:** $0/month for the memory system itself.

The only cost is the tokens your main LLM uses to process the recalled memories injected into context — but that's marginal (512 tokens per turn with our config).

## Questions?

Ask Jared. Or ask your agent to `hindsight recall "how Jared set up Hindsight"` — it probably knows.
