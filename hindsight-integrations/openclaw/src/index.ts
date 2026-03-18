import type { MoltbotPluginAPI, PluginConfig } from './types.js';
import { HindsightEmbedManager } from './embed-manager.js';
import { HindsightClient, type HindsightClientOptions } from './client.js';
import { dirname } from 'path';
import { fileURLToPath } from 'url';

// Module-level state
let embedManager: HindsightEmbedManager | null = null;
let client: HindsightClient | null = null;
let initPromise: Promise<void> | null = null;
let isInitialized = false;
let usingExternalApi = false; // Track if using external API (skip daemon management)

// Store the current plugin config for bank ID derivation
let currentPluginConfig: PluginConfig | null = null;

// Track which banks have had their mission set (to avoid re-setting on every request)
const banksWithMissionSet = new Set<string>();

// In-flight recall deduplication: concurrent recalls for the same bank reuse one promise
import type { RecallResponse } from './types.js';
const inflightRecalls = new Map<string, Promise<RecallResponse>>();
const RECALL_TIMEOUT_MS = 10_000;

// Cooldown + guard to prevent concurrent reinit attempts
let lastReinitAttempt = 0;
let isReinitInProgress = false;
const REINIT_COOLDOWN_MS = 30_000;

/**
 * Lazy re-initialization after startup failure.
 * Called by waitForReady when initPromise rejected but API may now be reachable.
 * Throttled to one attempt per 30s to avoid hammering a down service.
 */
async function lazyReinit(): Promise<void> {
  const now = Date.now();
  if (now - lastReinitAttempt < REINIT_COOLDOWN_MS || isReinitInProgress) {
    return;
  }
  isReinitInProgress = true;
  lastReinitAttempt = now;

  const config = currentPluginConfig;
  if (!config) {
    isReinitInProgress = false;
    return;
  }

  const externalApi = detectExternalApi(config);
  if (!externalApi.apiUrl) {
    isReinitInProgress = false;
    return; // Only external API mode supports lazy reinit
  }

  console.log('[Hindsight] Attempting lazy re-initialization...');
  try {
    await checkExternalApiHealth(externalApi.apiUrl);

    // Health check passed — set up env vars and create client
    process.env.HINDSIGHT_EMBED_API_URL = externalApi.apiUrl;
    if (externalApi.apiToken) {
      process.env.HINDSIGHT_EMBED_API_TOKEN = externalApi.apiToken;
    }

    const llmConfig = detectLLMConfig(config);
    client = new HindsightClient(buildClientOptions(llmConfig, config, externalApi));
    const defaultBankId = deriveBankId(undefined, config);
    client.setBankId(defaultBankId);

    if (config.bankMission && !config.dynamicBankId) {
      await client.setBankMission(config.bankMission);
    }

    usingExternalApi = true;
    isInitialized = true;
    // Replace the rejected initPromise with a resolved one
    initPromise = Promise.resolve();
    console.log('[Hindsight] ✓ Lazy re-initialization succeeded');
  } catch (error) {
    console.warn(`[Hindsight] Lazy re-initialization failed (will retry in ${REINIT_COOLDOWN_MS / 1000}s):`, error instanceof Error ? error.message : error);
  } finally {
    isReinitInProgress = false;
  }
}

// Global access for hooks (Moltbot loads hooks separately)
if (typeof global !== 'undefined') {
  (global as any).__hindsightClient = {
    getClient: () => client,
    waitForReady: async () => {
      if (isInitialized) {return;}
      if (initPromise) {
        try {
          await initPromise;
        } catch {
          // Init failed (e.g., health check timeout at startup).
          // Attempt lazy re-initialization so Hindsight recovers
          // once the API becomes reachable again.
          if (!isInitialized) {
            await lazyReinit();
          }
        }
      }
    },
    /**
     * Get a client configured for a specific agent context.
     * Derives the bank ID from the context for per-channel isolation.
     * Also ensures the bank mission is set on first use.
     */
    getClientForContext: async (ctx: PluginHookAgentContext | undefined) => {
      if (!client) {return null;}
      const config = currentPluginConfig || {};
      const bankId = deriveBankId(ctx, config);
      client.setBankId(bankId);

      // Set bank mission on first use of this bank (if configured)
      if (config.bankMission && config.dynamicBankId && !banksWithMissionSet.has(bankId)) {
        try {
          await client.setBankMission(config.bankMission);
          banksWithMissionSet.add(bankId);
          console.log(`[Hindsight] Set mission for new bank: ${bankId}`);
        } catch (error) {
          // Log but don't fail - bank mission is not critical
          console.warn(`[Hindsight] Could not set bank mission for ${bankId}: ${error}`);
        }
      }

      return client;
    },
    getPluginConfig: () => currentPluginConfig,
  };
}

// Get directory of current module
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Default bank name (fallback when channel context not available)
const DEFAULT_BANK_NAME = 'openclaw';

/**
 * Strip plugin-injected memory tags from content to prevent retain feedback loop.
 * Removes <hindsight_memories> and <relevant_memories> blocks that were injected
 * during before_agent_start so they don't get re-stored into the memory bank.
 */
export function stripMemoryTags(content: string): string {
  content = content.replace(/<hindsight_memories>[\s\S]*?<\/hindsight_memories>/g, '');
  content = content.replace(/<relevant_memories>[\s\S]*?<\/relevant_memories>/g, '');
  return content;
}

/**
 * Extract a recall query from a hook event's rawMessage or prompt.
 *
 * Prefers rawMessage (clean user text). Falls back to prompt, stripping
 * envelope formatting (System: lines, [Channel ...] headers, [from: X] footers).
 *
 * Returns null when no usable query (< 5 chars) can be extracted.
 */
export function extractRecallQuery(
  rawMessage: string | undefined,
  prompt: string | undefined,
): string | null {
  let recallQuery = rawMessage;
  if (!recallQuery || typeof recallQuery !== 'string' || recallQuery.trim().length < 5) {
    recallQuery = prompt;
    if (!recallQuery || typeof recallQuery !== 'string' || recallQuery.length < 5) {
      return null;
    }

    // Strip envelope-formatted prompts from any channel
    let cleaned = recallQuery;

    // Remove leading "System: ..." lines (from prependSystemEvents)
    cleaned = cleaned.replace(/^(?:System:.*\n)+\n?/, '');

    // Remove session abort hint
    cleaned = cleaned.replace(
      /^Note: The previous agent run was aborted[^\n]*\n\n/,
      '',
    );

    // Extract message after [ChannelName ...] envelope header
    const envelopeMatch = cleaned.match(
      /\[[A-Z][A-Za-z]*(?:\s[^\]]+)?\]\s*([\s\S]+)$/,
    );
    if (envelopeMatch) {
      cleaned = envelopeMatch[1];
    }

    // Remove trailing [from: SenderName] metadata (group chats)
    cleaned = cleaned.replace(/\n\[from:[^\]]*\]\s*$/, '');

    recallQuery = cleaned.trim() || recallQuery;
  }

  const trimmed = recallQuery.trim();
  if (trimmed.length < 5) return null;
  return trimmed;
}

/**
 * Agent context passed to plugin hooks.
 * These fields are populated by OpenClaw when invoking hooks.
 */
interface PluginHookAgentContext {
  agentId?: string;
  sessionKey?: string;
  workspaceDir?: string;
  messageProvider?: string;
  channelId?: string;
  senderId?: string;
}

/**
 * Derive a bank ID from the agent context.
 * Priority: bankId (direct override) > dynamicBankId > static default
 * Creates per-user banks: {messageProvider}-{senderId}
 * Falls back to default bank when context is unavailable.
 */
function deriveBankId(
  ctx: PluginHookAgentContext | undefined,
  pluginConfig: PluginConfig
): string {
  // Direct bank ID override — highest priority
  if (pluginConfig.bankId) {
    return pluginConfig.bankId;
  }

  // If dynamic bank ID is disabled, use static bank
  if (pluginConfig.dynamicBankId === false) {
    return pluginConfig.bankIdPrefix
      ? `${pluginConfig.bankIdPrefix}-${DEFAULT_BANK_NAME}`
      : DEFAULT_BANK_NAME;
  }

  const channelType = ctx?.messageProvider || 'unknown';
  const userId = ctx?.senderId || 'default';

  // Build bank ID: {prefix?}-{channelType}-{senderId}
  const baseBankId = `${channelType}-${userId}`;
  return pluginConfig.bankIdPrefix
    ? `${pluginConfig.bankIdPrefix}-${baseBankId}`
    : baseBankId;
}

// Provider detection from standard env vars
const PROVIDER_DETECTION = [
  { name: 'openai', keyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-4o-mini' },
  { name: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-3-5-haiku-20241022' },
  { name: 'gemini', keyEnv: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-flash' },
  { name: 'groq', keyEnv: 'GROQ_API_KEY', defaultModel: 'openai/gpt-oss-20b' },
  { name: 'ollama', keyEnv: '', defaultModel: 'llama3.2' },
  { name: 'openai-codex', keyEnv: '', defaultModel: 'gpt-5.2-codex' },
  { name: 'claude-code', keyEnv: '', defaultModel: 'claude-sonnet-4-5-20250929' },
];

function detectLLMConfig(pluginConfig?: PluginConfig): {
  provider: string;
  apiKey: string;
  model?: string;
  baseUrl?: string;
  source: string;
} {
  // Override values from HINDSIGHT_API_LLM_* env vars (highest priority)
  const overrideProvider = process.env.HINDSIGHT_API_LLM_PROVIDER;
  const overrideModel = process.env.HINDSIGHT_API_LLM_MODEL;
  const overrideKey = process.env.HINDSIGHT_API_LLM_API_KEY;
  const overrideBaseUrl = process.env.HINDSIGHT_API_LLM_BASE_URL;

  // Priority 1: If provider is explicitly set via env var, use that
  if (overrideProvider) {
    // Providers that don't require an API key (use OAuth or local models)
    const noKeyRequired = ['ollama', 'openai-codex', 'claude-code'];
    if (!overrideKey && !noKeyRequired.includes(overrideProvider)) {
      throw new Error(
        `HINDSIGHT_API_LLM_PROVIDER is set to "${overrideProvider}" but HINDSIGHT_API_LLM_API_KEY is not set.\n` +
        `Please set: export HINDSIGHT_API_LLM_API_KEY=your-api-key`
      );
    }

    const providerInfo = PROVIDER_DETECTION.find(p => p.name === overrideProvider);
    return {
      provider: overrideProvider,
      apiKey: overrideKey || '',
      model: overrideModel || (providerInfo?.defaultModel),
      baseUrl: overrideBaseUrl,
      source: 'HINDSIGHT_API_LLM_PROVIDER override',
    };
  }

  // Priority 2: Plugin config llmProvider/llmModel
  if (pluginConfig?.llmProvider) {
    const providerInfo = PROVIDER_DETECTION.find(p => p.name === pluginConfig.llmProvider);

    // Resolve API key: llmApiKeyEnv > provider's standard keyEnv
    let apiKey = '';
    if (pluginConfig.llmApiKeyEnv) {
      apiKey = process.env[pluginConfig.llmApiKeyEnv] || '';
    } else if (providerInfo?.keyEnv) {
      apiKey = process.env[providerInfo.keyEnv] || '';
    }

    // Providers that don't require an API key (use OAuth or local models)
    const noKeyRequired = ['ollama', 'openai-codex', 'claude-code'];
    if (!apiKey && !noKeyRequired.includes(pluginConfig.llmProvider)) {
      const keySource = pluginConfig.llmApiKeyEnv || providerInfo?.keyEnv || 'unknown';
      throw new Error(
        `Plugin config llmProvider is set to "${pluginConfig.llmProvider}" but no API key found.\n` +
        `Expected env var: ${keySource}\n` +
        `Set the env var or use llmApiKeyEnv in plugin config to specify a custom env var name.`
      );
    }

    return {
      provider: pluginConfig.llmProvider,
      apiKey,
      model: pluginConfig.llmModel || overrideModel || providerInfo?.defaultModel,
      baseUrl: overrideBaseUrl,
      source: 'plugin config',
    };
  }

  // Priority 3: Auto-detect from standard provider env vars
  for (const providerInfo of PROVIDER_DETECTION) {
    const apiKey = providerInfo.keyEnv ? process.env[providerInfo.keyEnv] : '';

    // Skip providers that don't use API keys in auto-detection (must be explicitly requested)
    const noKeyRequired = ['ollama', 'openai-codex', 'claude-code'];
    if (noKeyRequired.includes(providerInfo.name)) {
      continue;
    }

    if (apiKey) {
      return {
        provider: providerInfo.name,
        apiKey,
        model: overrideModel || providerInfo.defaultModel,
        baseUrl: overrideBaseUrl, // Only use explicit HINDSIGHT_API_LLM_BASE_URL
        source: `auto-detected from ${providerInfo.keyEnv}`,
      };
    }
  }

  // No configuration found - show helpful error
  throw new Error(
    `No LLM configuration found for Hindsight memory plugin.\n\n` +
    `Option 1: Set a standard provider API key (auto-detect):\n` +
    `  export OPENAI_API_KEY=sk-your-key        # Uses gpt-4o-mini\n` +
    `  export ANTHROPIC_API_KEY=your-key       # Uses claude-3-5-haiku\n` +
    `  export GEMINI_API_KEY=your-key          # Uses gemini-2.5-flash\n` +
    `  export GROQ_API_KEY=your-key            # Uses openai/gpt-oss-20b\n\n` +
    `Option 2: Use Codex or Claude Code (no API key needed):\n` +
    `  export HINDSIGHT_API_LLM_PROVIDER=openai-codex    # Requires 'codex auth login'\n` +
    `  export HINDSIGHT_API_LLM_PROVIDER=claude-code     # Requires Claude Code CLI\n\n` +
    `Option 3: Set llmProvider in openclaw.json plugin config:\n` +
    `  "llmProvider": "openai", "llmModel": "gpt-4o-mini"\n\n` +
    `Option 4: Override with Hindsight-specific env vars:\n` +
    `  export HINDSIGHT_API_LLM_PROVIDER=openai\n` +
    `  export HINDSIGHT_API_LLM_MODEL=gpt-4o-mini\n` +
    `  export HINDSIGHT_API_LLM_API_KEY=sk-your-key\n` +
    `  export HINDSIGHT_API_LLM_BASE_URL=https://openrouter.ai/api/v1  # Optional\n\n` +
    `Tip: Use a cheap/fast model for memory extraction (e.g., gpt-4o-mini, claude-3-5-haiku, or free models on OpenRouter)`
  );
}

/**
 * Detect external Hindsight API configuration.
 * Priority: env vars > plugin config
 */
function detectExternalApi(pluginConfig?: PluginConfig): {
  apiUrl: string | null;
  apiToken: string | null;
} {
  const apiUrl = process.env.HINDSIGHT_EMBED_API_URL || pluginConfig?.hindsightApiUrl || null;
  const apiToken = process.env.HINDSIGHT_EMBED_API_TOKEN || pluginConfig?.hindsightApiToken || null;
  return { apiUrl, apiToken };
}

/**
 * Build HindsightClientOptions from LLM config, plugin config, and external API settings.
 */
function buildClientOptions(
  llmConfig: { provider: string; apiKey: string; model?: string },
  pluginCfg: PluginConfig,
  externalApi: { apiUrl: string | null; apiToken: string | null },
): HindsightClientOptions {
  return {
    llmProvider: llmConfig.provider,
    llmApiKey: llmConfig.apiKey,
    llmModel: llmConfig.model,
    embedVersion: pluginCfg.embedVersion,
    embedPackagePath: pluginCfg.embedPackagePath,
    apiUrl: externalApi.apiUrl ?? undefined,
    apiToken: externalApi.apiToken ?? undefined,
  };
}

/**
 * Health check for external Hindsight API.
 * Retries up to 3 times with 2s delay — container DNS may not be ready on first boot.
 */
async function checkExternalApiHealth(apiUrl: string): Promise<void> {
  const healthUrl = `${apiUrl.replace(/\/$/, '')}/health`;
  const maxRetries = 3;
  const retryDelay = 2000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[Hindsight] Checking external API health at ${healthUrl}... (attempt ${attempt}/${maxRetries})`);
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      const data = await response.json() as { status?: string };
      console.log(`[Hindsight] External API health: ${JSON.stringify(data)}`);
      return;
    } catch (error) {
      if (attempt < maxRetries) {
        console.log(`[Hindsight] Health check attempt ${attempt} failed, retrying in ${retryDelay}ms...`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      } else {
        throw new Error(`Cannot connect to external Hindsight API at ${apiUrl}: ${error}`, { cause: error });
      }
    }
  }
}

function getPluginConfig(api: MoltbotPluginAPI): PluginConfig {
  const config = api.config.plugins?.entries?.['hindsight-openclaw']?.config || {};
  const defaultMission = 'You are an AI assistant helping users across multiple communication channels (Telegram, Slack, Discord, etc.). Remember user preferences, instructions, and important context from conversations to provide personalized assistance.';

  return {
    bankMission: config.bankMission || defaultMission,
    embedPort: config.embedPort || 0,
    daemonIdleTimeout: config.daemonIdleTimeout !== undefined ? config.daemonIdleTimeout : 0,
    embedVersion: config.embedVersion || 'latest',
    embedPackagePath: config.embedPackagePath,
    llmProvider: config.llmProvider,
    llmModel: config.llmModel,
    llmApiKeyEnv: config.llmApiKeyEnv,
    hindsightApiUrl: config.hindsightApiUrl,
    hindsightApiToken: config.hindsightApiToken,
    apiPort: config.apiPort || 9077,
    // Dynamic bank ID options (default: enabled)
    dynamicBankId: config.dynamicBankId !== false,
    bankIdPrefix: config.bankIdPrefix,
    bankId: config.bankId, // Direct bank ID override
    excludeProviders: Array.isArray(config.excludeProviders) ? config.excludeProviders : [],
    maxRecallTokens: config.maxRecallTokens,
    retainFilter: config.retainFilter,
  };
}

export default function (api: MoltbotPluginAPI) {
  try {
    console.log('[Hindsight] Plugin loading...');

    // Get plugin config first (needed for LLM detection)
    console.log('[Hindsight] Getting plugin config...');
    const pluginConfig = getPluginConfig(api);

    // Store config globally for bank ID derivation in hooks
    currentPluginConfig = pluginConfig;

    // Detect LLM configuration (env vars > plugin config > auto-detect)
    console.log('[Hindsight] Detecting LLM config...');
    const llmConfig = detectLLMConfig(pluginConfig);

    const baseUrlInfo = llmConfig.baseUrl ? `, base URL: ${llmConfig.baseUrl}` : '';
    const modelInfo = llmConfig.model || 'default';

    if (llmConfig.provider === 'ollama') {
      console.log(`[Hindsight] ✓ Using provider: ${llmConfig.provider}, model: ${modelInfo} (${llmConfig.source})`);
    } else {
      console.log(`[Hindsight] ✓ Using provider: ${llmConfig.provider}, model: ${modelInfo} (${llmConfig.source}${baseUrlInfo})`);
    }
    if (pluginConfig.bankMission) {
      console.log(`[Hindsight] Custom bank mission configured: "${pluginConfig.bankMission.substring(0, 50)}..."`);
    }

    // Log bank ID mode
    if (pluginConfig.bankId) {
      console.log(`[Hindsight] ✓ Using fixed bank ID: ${pluginConfig.bankId}`);
    } else if (pluginConfig.dynamicBankId) {
      const prefixInfo = pluginConfig.bankIdPrefix ? ` (prefix: ${pluginConfig.bankIdPrefix})` : '';
      console.log(`[Hindsight] ✓ Dynamic bank IDs enabled${prefixInfo} - each channel gets isolated memory`);
    } else {
      console.log(`[Hindsight] Dynamic bank IDs disabled - using static bank: ${DEFAULT_BANK_NAME}`);
    }

    // Detect external API mode
    const externalApi = detectExternalApi(pluginConfig);

    // Get API port from config (default: 9077)
    const apiPort = pluginConfig.apiPort || 9077;

    if (externalApi.apiUrl) {
      // External API mode - skip local daemon
      usingExternalApi = true;
      console.log(`[Hindsight] ✓ Using external API: ${externalApi.apiUrl}`);

      // Set env vars so CLI commands (uvx hindsight-embed) use external API
      process.env.HINDSIGHT_EMBED_API_URL = externalApi.apiUrl;
      if (externalApi.apiToken) {
        process.env.HINDSIGHT_EMBED_API_TOKEN = externalApi.apiToken;
        console.log('[Hindsight] API token configured');
      }
    } else {
      console.log(`[Hindsight] Daemon idle timeout: ${pluginConfig.daemonIdleTimeout}s (0 = never timeout)`);
      console.log(`[Hindsight] API Port: ${apiPort}`);
    }

    // Initialize in background (non-blocking)
    console.log('[Hindsight] Starting initialization in background...');
    initPromise = (async () => {
      try {
        if (usingExternalApi && externalApi.apiUrl) {
          // External API mode - check health, skip daemon startup
          console.log('[Hindsight] External API mode - skipping local daemon...');
          await checkExternalApiHealth(externalApi.apiUrl);

          // Initialize client with direct HTTP mode
          console.log('[Hindsight] Creating HindsightClient (HTTP mode)...');
          client = new HindsightClient(buildClientOptions(llmConfig, pluginConfig, externalApi));

          // Set default bank (will be overridden per-request when dynamic bank IDs are enabled)
          const defaultBankId = deriveBankId(undefined, pluginConfig);
          console.log(`[Hindsight] Default bank: ${defaultBankId}`);
          client.setBankId(defaultBankId);

          // Note: Bank mission will be set per-bank when dynamic bank IDs are enabled
          // For now, set it on the default bank
          if (pluginConfig.bankMission && !pluginConfig.dynamicBankId) {
            console.log(`[Hindsight] Setting bank mission...`);
            await client.setBankMission(pluginConfig.bankMission);
          }

          isInitialized = true;
          console.log('[Hindsight] ✓ Ready (external API mode)');
        } else {
          // Local daemon mode - start hindsight-embed daemon
          console.log('[Hindsight] Creating HindsightEmbedManager...');
          embedManager = new HindsightEmbedManager(
            apiPort,
            llmConfig.provider,
            llmConfig.apiKey,
            llmConfig.model,
            llmConfig.baseUrl,
            pluginConfig.daemonIdleTimeout,
            pluginConfig.embedVersion,
            pluginConfig.embedPackagePath
          );

          // Start the embedded server
          console.log('[Hindsight] Starting embedded server...');
          await embedManager.start();

          // Initialize client (local daemon mode — no apiUrl)
          console.log('[Hindsight] Creating HindsightClient (subprocess mode)...');
          client = new HindsightClient(buildClientOptions(llmConfig, pluginConfig, { apiUrl: null, apiToken: null }));

          // Set default bank (will be overridden per-request when dynamic bank IDs are enabled)
          const defaultBankId = deriveBankId(undefined, pluginConfig);
          console.log(`[Hindsight] Default bank: ${defaultBankId}`);
          client.setBankId(defaultBankId);

          // Note: Bank mission will be set per-bank when dynamic bank IDs are enabled
          // For now, set it on the default bank
          if (pluginConfig.bankMission && !pluginConfig.dynamicBankId) {
            console.log(`[Hindsight] Setting bank mission...`);
            await client.setBankMission(pluginConfig.bankMission);
          }

          isInitialized = true;
          console.log('[Hindsight] ✓ Ready');
        }
      } catch (error) {
        console.error('[Hindsight] Initialization error:', error);
        throw error;
      }
    })();

    // Suppress unhandled rejection — service.start() will await and handle errors
    initPromise.catch(() => {});

    // Register background service for cleanup
    console.log('[Hindsight] Registering service...');
    api.registerService({
      id: 'hindsight-memory',
      async start() {
        console.log('[Hindsight] Service start called...');

        // Wait for background init if still pending
        if (initPromise) {
          try {
            await initPromise;
          } catch (error) {
            console.error('[Hindsight] Initial initialization failed:', error);
            // Continue to health check below
          }
        }

        // External API mode: check external API health
        if (usingExternalApi) {
          const externalApi = detectExternalApi(pluginConfig);
          if (externalApi.apiUrl && isInitialized) {
            try {
              await checkExternalApiHealth(externalApi.apiUrl);
              console.log('[Hindsight] External API is healthy');
              return;
            } catch (error) {
              console.error('[Hindsight] External API health check failed:', error);
              // Reset state for reinitialization attempt
              client = null;
              isInitialized = false;
            }
          }
        } else {
          // Local daemon mode: check daemon health (handles SIGUSR1 restart case)
          if (embedManager && isInitialized) {
            const healthy = await embedManager.checkHealth();
            if (healthy) {
              console.log('[Hindsight] Daemon is healthy');
              return;
            }

            console.log('[Hindsight] Daemon is not responding - reinitializing...');
            // Reset state for reinitialization
            embedManager = null;
            client = null;
            isInitialized = false;
          }
        }

        // Reinitialize if needed (fresh start or recovery)
        if (!isInitialized) {
          console.log('[Hindsight] Reinitializing...');
          const reinitPluginConfig = getPluginConfig(api);
          currentPluginConfig = reinitPluginConfig;
          const llmConfig = detectLLMConfig(reinitPluginConfig);
          const externalApi = detectExternalApi(reinitPluginConfig);
          const apiPort = reinitPluginConfig.apiPort || 9077;

          if (externalApi.apiUrl) {
            // External API mode
            usingExternalApi = true;
            process.env.HINDSIGHT_EMBED_API_URL = externalApi.apiUrl;
            if (externalApi.apiToken) {
              process.env.HINDSIGHT_EMBED_API_TOKEN = externalApi.apiToken;
            }

            await checkExternalApiHealth(externalApi.apiUrl);

            client = new HindsightClient(buildClientOptions(llmConfig, reinitPluginConfig, externalApi));
            const defaultBankId = deriveBankId(undefined, reinitPluginConfig);
            client.setBankId(defaultBankId);

            if (reinitPluginConfig.bankMission && !reinitPluginConfig.dynamicBankId) {
              await client.setBankMission(reinitPluginConfig.bankMission);
            }

            isInitialized = true;
            console.log('[Hindsight] Reinitialization complete (external API mode)');
          } else {
            // Local daemon mode
            embedManager = new HindsightEmbedManager(
              apiPort,
              llmConfig.provider,
              llmConfig.apiKey,
              llmConfig.model,
              llmConfig.baseUrl,
              reinitPluginConfig.daemonIdleTimeout,
              reinitPluginConfig.embedVersion,
              reinitPluginConfig.embedPackagePath
            );

            await embedManager.start();

            client = new HindsightClient(buildClientOptions(llmConfig, reinitPluginConfig, { apiUrl: null, apiToken: null }));
            const defaultBankId = deriveBankId(undefined, reinitPluginConfig);
            client.setBankId(defaultBankId);

            if (reinitPluginConfig.bankMission && !reinitPluginConfig.dynamicBankId) {
              await client.setBankMission(reinitPluginConfig.bankMission);
            }

            isInitialized = true;
            console.log('[Hindsight] Reinitialization complete');
          }
        }
      },

      async stop() {
        try {
          console.log('[Hindsight] Service stopping...');

          // Only stop daemon if in local mode
          if (!usingExternalApi && embedManager) {
            await embedManager.stop();
            embedManager = null;
          }

          client = null;
          isInitialized = false;

          console.log('[Hindsight] Service stopped');
        } catch (error) {
          console.error('[Hindsight] Service stop error:', error);
          throw error;
        }
      },
    });

    console.log('[Hindsight] Plugin loaded successfully');

    // Register agent hooks for auto-recall and auto-retention
    console.log('[Hindsight] Registering agent hooks...');

    // Store session key and context for retention
    let currentSessionKey: string | undefined;
    let currentAgentContext: PluginHookAgentContext | undefined;

    // Auto-recall: Inject relevant memories before agent processes the message
    // Hook signature: (event, ctx) where event has {prompt, messages?} and ctx has agent context
    api.on('before_agent_start', async (event: any, ctx?: PluginHookAgentContext) => {
      try {
        // Capture session key and context for use in agent_end
        if (ctx?.sessionKey) {
          currentSessionKey = ctx.sessionKey;
        }
        currentAgentContext = ctx;

        // Check if this provider is excluded
        if (ctx?.messageProvider && pluginConfig.excludeProviders?.includes(ctx.messageProvider)) {
          console.log(`[Hindsight] Skipping recall for excluded provider: ${ctx.messageProvider}`);
          return;
        }

        // Derive bank ID from context
        const bankId = deriveBankId(ctx, pluginConfig);
        console.log(`[Hindsight] before_agent_start - bank: ${bankId}, channel: ${ctx?.messageProvider}/${ctx?.channelId}`);

        // Get the user's latest message for recall — only the raw user text, not the full prompt
        // rawMessage is clean user text; prompt includes envelope, system events, media notes, etc.
        const extracted = extractRecallQuery(event.rawMessage, event.prompt);
        if (!extracted) {
          return;
        }

        // Skip recall for short messages — "yes", "ok", "proceed", etc. don't benefit from memory injection
        if (extracted.length < 20) {
          console.log(`[Hindsight] Skipping recall for short message (${extracted.length} chars): "${extracted}"`);
          return;
        }

        let prompt = extracted;

        // Truncate — Hindsight API recall has a 500 token limit; 800 chars stays safely under even with non-ASCII
        const MAX_RECALL_QUERY_CHARS = 800;
        if (prompt.length > MAX_RECALL_QUERY_CHARS) {
          prompt = prompt.substring(0, MAX_RECALL_QUERY_CHARS);
        }

        // Wait for client to be ready
        const clientGlobal = (global as any).__hindsightClient;
        if (!clientGlobal) {
          console.log('[Hindsight] Client global not available, skipping auto-recall');
          return;
        }

        await clientGlobal.waitForReady();

        // Get client configured for this context's bank (async to handle mission setup)
        const client = await clientGlobal.getClientForContext(ctx);
        if (!client) {
          console.log('[Hindsight] Client not initialized, skipping auto-recall');
          return;
        }

        const maxRecallTokens = pluginConfig.maxRecallTokens || 1024;
        console.log(`[Hindsight] Auto-recall for bank ${bankId}, prompt: ${prompt.substring(0, 50)}, maxTokens: ${maxRecallTokens}`);

        // Recall with deduplication: reuse in-flight request for same bank
        const recallKey = bankId;
        const existing = inflightRecalls.get(recallKey);
        let recallPromise: Promise<RecallResponse>;
        if (existing) {
          console.log(`[Hindsight] Reusing in-flight recall for bank ${bankId}`);
          recallPromise = existing;
        } else {
          recallPromise = client.recall({ query: prompt, max_tokens: maxRecallTokens, types: ['world', 'experience'] }, RECALL_TIMEOUT_MS);
          inflightRecalls.set(recallKey, recallPromise);
          void recallPromise.catch(() => {}).finally(() => inflightRecalls.delete(recallKey));
        }

        const response = await recallPromise;

        if (!response.results || response.results.length === 0) {
          console.log('[Hindsight] No memories found for auto-recall');
          return;
        }

        // Format memories as JSON with all fields from recall
        const memoriesJson = JSON.stringify(response.results, null, 2);

        const contextMessage = `<hindsight_memories>
Relevant memories from past conversations (prioritize recent when conflicting):
${memoriesJson}

User message: ${prompt}
</hindsight_memories>`;

        console.log(`[Hindsight] Auto-recall: Injecting ${response.results.length} memories from bank ${bankId}`);

        // Inject context before the user message
        return { prependContext: contextMessage };
      } catch (error) {
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          console.warn(`[Hindsight] Auto-recall timed out after ${RECALL_TIMEOUT_MS}ms, skipping memory injection`);
        } else if (error instanceof Error && error.name === 'AbortError') {
          console.warn(`[Hindsight] Auto-recall aborted after ${RECALL_TIMEOUT_MS}ms, skipping memory injection`);
        } else {
          console.error('[Hindsight] Auto-recall error:', error);
        }
        return;
      }
    });

    // RE-ENABLED 2026-03-07: Smart triage now uses Claude Code (Sonnet 4.5 via Max sub)
    // instead of llama3.2 3B. Much better judgment for retain/skip decisions, zero cost.
    // 2026-03-07: Only runs every TRIAGE_INTERVAL turns to conserve Max quota.
    const TRIAGE_INTERVAL = 10;
    const triageTurnCounters: Record<string, number> = {};

    api.on('agent_end', async (event: any, ctx?: PluginHookAgentContext) => {
      try {
        const effectiveCtx = ctx || currentAgentContext;
        const sessionKey = effectiveCtx?.sessionKey || currentSessionKey || '';

        // Skip cron/subagent sessions
        if (sessionKey.includes(':cron:') || sessionKey.includes(':subagent:')) {
          return;
        }

        // Check if this provider is excluded
        if (effectiveCtx?.messageProvider && pluginConfig.excludeProviders?.includes(effectiveCtx.messageProvider)) {
          return;
        }

        // Check event success and messages
        if (!event.success || !Array.isArray(event.messages) || event.messages.length === 0) {
          return;
        }

        // Turn counter: only triage every TRIAGE_INTERVAL turns per session
        // This conserves Claude Code / Max subscription quota
        triageTurnCounters[sessionKey] = (triageTurnCounters[sessionKey] || 0) + 1;
        if (triageTurnCounters[sessionKey] % TRIAGE_INTERVAL !== 0) {
          return;
        }
        console.log(`[Hindsight Triage] Turn ${triageTurnCounters[sessionKey]} for ${sessionKey} — running triage`);

        // Use last 10 messages to match the triage interval — covers the full window
        // since the last triage check
        const recentMessages = event.messages.slice(-10);
        const retainFilter = pluginConfig.retainFilter;

        const recentText = recentMessages
          .filter((msg: any) => {
            let content = '';
            if (typeof msg.content === 'string') content = msg.content;
            else if (Array.isArray(msg.content)) content = msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');

            if (retainFilter?.excludePatterns?.length) {
              if (retainFilter.excludePatterns.find((p: string) => content.includes(p))) return false;
            }
            return true;
          })
          .map((msg: any) => {
            const role = msg.role || 'unknown';
            let content = '';
            if (typeof msg.content === 'string') content = msg.content;
            else if (Array.isArray(msg.content)) content = msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');

            content = stripMemoryTags(content);
            // Truncate very long messages to 500 chars for triage
            if (content.length > 500) content = content.substring(0, 500) + '...';
            return `${role}: ${content}`;
          })
          .join('\n\n');

        if (!recentText.trim() || recentText.length < 50) {
          return;
        }

        // ASYNC: Fire-and-forget triage via Claude Code CLI
        // Don't block the agent turn — triage runs in background
        (async () => {
          try {
            const { exec: execCb } = await import('node:child_process');
            const { promisify } = await import('node:util');
            const execAsync = promisify(execCb);

            const triageSystemPrompt = `You are a memory triage filter. Output ONLY valid JSON, no markdown, no explanation, no tool use.

DEFAULT: Skip. Only retain if there is a CLEAR, DURABLE insight.
Retain ONLY if: explicit decision with reasoning, user preference stated, lesson/fix/workaround found, project status change, new workflow defined, architecture change.
SKIP (return retain:false): routine ops, status checks, greetings, questions without answers, tool output/results, MCP/plugin connection logs, file listings, API responses, heartbeat results, system diagnostics, "X tools loaded", timer updates, sync results, cron output, error logs without resolution, metadata about sessions/files, assistant narrating its own actions.

Output ONE JSON object:
- If worth retaining: {"retain":true,"summary":"<what was decided/learned>","tags":["type:decision"]}
- If not: {"retain":false}

Tags must use: type: (decision|preference|lesson|workflow|architecture|troubleshooting|reference), and optionally project:, platform:, person:, domain:, client:
Summary must describe the ACTUAL content — lead with the conclusion, not "user discussed X".`;

            // Use Claude Code CLI (free via Max subscription)
            const escapedPrompt = triageSystemPrompt.replace(/'/g, "'\\''");
            const userMsg = `Classify these messages:\\n\\n${recentText.replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/\n/g, '\\n')}`;

            const { stdout } = await execAsync(
              `claude -p --system-prompt '${escapedPrompt}' --output-format text --max-turns 1 --no-session-persistence '${userMsg}'`,
              {
                timeout: 30000,
                env: {
                  ...process.env,
                  PATH: process.env.PATH + ':/usr/local/bin:/opt/homebrew/bin:' + (process.env.HOME || '') + '/.claude/local'
                }
              }
            );

            // Parse triage response
            let triageDecision: any;
            try {
              let responseStr = String(stdout).trim();
              // Strip markdown code blocks if present
              responseStr = responseStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
              const jsonMatch = responseStr.match(/\{[^{}]*\}/);
              triageDecision = jsonMatch ? JSON.parse(jsonMatch[0]) : { retain: false };
            } catch {
              console.log('[Hindsight Triage] Could not parse Claude Code response, skipping. Raw:', String(stdout).substring(0, 200));
              return;
            }

            if (!triageDecision.retain) {
              console.log('[Hindsight Triage] Claude Code says: not worth retaining, skipping');
              return;
            }

            console.log(`[Hindsight Triage] RETAINING: ${triageDecision.summary || 'no summary'}`);

            // Content passed triage — retain the summary + recent messages to Hindsight
            const clientGlobal = (global as any).__hindsightClient;
            if (!clientGlobal) return;
            await clientGlobal.waitForReady();
            const client = await clientGlobal.getClientForContext(effectiveCtx);
            if (!client) return;

            const retainContent = triageDecision.summary
              ? `${triageDecision.summary}\n\n---\nSource messages:\n${recentText}`
              : recentText;

            const documentId = `triage-${effectiveCtx?.sessionKey || 'session'}-${Date.now()}`;

            // Use the Hindsight API directly to include tags
            const retainPayload = JSON.stringify({
              items: [{
                content: retainContent,
                context: `Smart triage retain from session ${sessionKey}`,
                tags: [
                  ...(triageDecision.tags || []),
                  'source:smart-triage',
                  'status:active'
                ]
              }],
              document_id: documentId
            });

            const hindsightUrl = pluginConfig.hindsightApiUrl || 'http://127.0.0.1:8888';
            const bankId = deriveBankId(effectiveCtx, pluginConfig);

            // Use node:http for Hindsight API call
            const { default: http } = await import('node:http');
            await new Promise((resolve, reject) => {
              const url = new URL(`${hindsightUrl}/v1/default/banks/${bankId}/memories`);
              const reqH = http.request({
                hostname: url.hostname,
                port: url.port,
                path: url.pathname,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                timeout: 15000
              }, (res: any) => {
                let data = '';
                res.on('data', (chunk: any) => data += chunk);
                res.on('end', () => resolve(data));
              });
              reqH.on('error', reject);
              reqH.on('timeout', () => { reqH.destroy(); reject(new Error('timeout')); });
              reqH.write(retainPayload);
              reqH.end();
            });

            console.log(`[Hindsight Triage] Successfully retained to bank ${bankId}: ${documentId}`);

            // Post to #memory-log Discord channel for passive review
            // React 👎 to delete; document_id included for traceability
            try {
              const discordToken = process.env.DISCORD_BOT_TOKEN;
              const memoryLogChannel = '1479663187354845348';
              if (discordToken) {
                const tagStr = (triageDecision.tags || []).join(', ');
                const summary = triageDecision.summary || 'No summary';
                const logMsg = `🧠 **Memory Retained**\n> ${summary}\n\n**Tags:** \`${tagStr || 'none'}\`\n**Source:** \`${sessionKey}\`\n**Doc ID:** \`${documentId}\`\n\n_React 👎 to delete this memory_`;
                const discordPayload = JSON.stringify({ content: logMsg });

                const { default: https } = await import('node:https');
                const discordReq = https.request({
                  hostname: 'discord.com',
                  path: `/api/v10/channels/${memoryLogChannel}/messages`,
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bot ${discordToken}`,
                    'Content-Length': Buffer.byteLength(discordPayload)
                  },
                  timeout: 5000
                }, () => {});
                discordReq.on('error', () => {});
                discordReq.write(discordPayload);
                discordReq.end();
              }
            } catch (discordErr: any) {
              // Non-fatal — logging to Discord is best-effort
              console.log(`[Hindsight Triage] Discord log failed (non-fatal): ${discordErr.message}`);
            }
          } catch (triageError: any) {
            // Triage failure is non-fatal — content will be caught by harvest or before_reset
            console.log(`[Hindsight Triage] Triage failed (non-fatal): ${triageError.message || triageError}`);
          }
        })();
      } catch (error) {
        console.error('[Hindsight] Error retaining messages:', error);
      }
    });
    // before_reset: Triage session transcript via Claude Code before flushing to Hindsight
    // Runs BEFORE the session is cleared on /new or /reset
    // 2026-03-07: Now triages via Claude Code instead of dumping raw transcript (fixes noise)
    api.on('before_reset', async (event: any, ctx?: PluginHookAgentContext) => {
      try {
        const bankId = deriveBankId(ctx, pluginConfig);
        const sessionKey = ctx?.sessionKey || 'unknown';
        console.log(`[Hindsight] before_reset triggered - bank: ${bankId}, reason: ${event.reason}`);

        const messages = event.messages;
        if (!Array.isArray(messages) || messages.length === 0) {
          console.log('[Hindsight] before_reset: no messages to retain');
          return;
        }

        // Filter out noise messages
        const retainFilter = pluginConfig.retainFilter;
        const filteredMessages = messages.filter((msg: any) => {
          let content = '';
          if (typeof msg.content === 'string') {
            content = msg.content;
          } else if (Array.isArray(msg.content)) {
            content = msg.content
              .filter((block: any) => block.type === 'text')
              .map((block: any) => block.text)
              .join('\n');
          }
          if (retainFilter?.excludePatterns?.length) {
            const matched = retainFilter.excludePatterns.find((p: string) => content.includes(p));
            if (matched) return false;
          }
          return true;
        });

        console.log(`[Hindsight] before_reset: ${messages.length} total messages, ${filteredMessages.length} after filtering`);

        // Build a condensed transcript for triage (truncate each message to keep it manageable)
        const transcript = filteredMessages
          .map((msg: any) => {
            const role = msg.role || 'unknown';
            let content = '';
            if (typeof msg.content === 'string') {
              content = msg.content;
            } else if (Array.isArray(msg.content)) {
              content = msg.content
                .filter((block: any) => block.type === 'text')
                .map((block: any) => block.text)
                .join('\n');
            }
            content = stripMemoryTags(content);
            // Truncate individual messages to 300 chars for triage prompt
            if (content.length > 300) content = content.substring(0, 300) + '...';
            return `${role}: ${content}`;
          })
          .join('\n\n');

        if (!transcript.trim() || transcript.length < 100) {
          console.log('[Hindsight] before_reset: transcript too short after filtering, skipping');
          return;
        }

        // Triage via Claude Code CLI — extract only durable insights
        try {
          const { exec: execCb } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execAsync = promisify(execCb);

          const triageSystemPrompt = `You are a session knowledge extractor. Given a conversation transcript, extract ONLY durable, reusable knowledge. Output valid JSON array, no markdown.

DEFAULT: Most conversations have little worth retaining. Be aggressive about filtering.
Extract ONLY: explicit decisions with reasoning, user preferences, lessons/fixes/workarounds, project status changes, new workflows, architecture changes.
SKIP: routine ops, status checks, greetings, Q&A without lasting value, tool output, file listings, API responses, heartbeats, diagnostics, timer updates, sync results, cron output, error logs without resolution.

Output a JSON object:
- If insights found: {"items":[{"summary":"<conclusion first, then why>","tags":["type:decision","project:X"]},...]}
- If nothing durable: {"items":[]}

Each summary must be under 200 words, lead with the conclusion, include specific names.
Tags must use: type: (decision|preference|lesson|workflow|architecture|troubleshooting|reference), and optionally project:, platform:, person:, domain:, client:`;

          const escapedPrompt = triageSystemPrompt.replace(/'/g, "'\\''");
          // Truncate transcript to ~4000 chars to keep Claude Code call fast
          const truncatedTranscript = transcript.length > 4000 ? transcript.substring(0, 4000) + '\n\n[...truncated...]' : transcript;
          const userMsg = `Extract durable knowledge from this session transcript:\\n\\n${truncatedTranscript.replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/\n/g, '\\n')}`;

          const { stdout } = await execAsync(
            `claude -p --system-prompt '${escapedPrompt}' --output-format text --max-turns 1 --no-session-persistence '${userMsg}'`,
            {
              timeout: 60000, // longer timeout for session-length content
              env: {
                ...process.env,
                PATH: process.env.PATH + ':/usr/local/bin:/opt/homebrew/bin:' + (process.env.HOME || '') + '/.claude/local'
              }
            }
          );

          // Parse triage response
          let extractedItems: Array<{ summary: string; tags: string[] }> = [];
          try {
            let responseStr = String(stdout).trim();
            responseStr = responseStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
            const jsonMatch = responseStr.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              const parsed = JSON.parse(jsonMatch[0]);
              extractedItems = Array.isArray(parsed.items) ? parsed.items : [];
            }
          } catch {
            console.log('[Hindsight] before_reset: Could not parse Claude Code triage response, skipping. Raw:', String(stdout).substring(0, 200));
            return;
          }

          if (extractedItems.length === 0) {
            console.log('[Hindsight] before_reset: Claude Code found no durable knowledge, skipping');
            return;
          }

          console.log(`[Hindsight] before_reset: Claude Code extracted ${extractedItems.length} insights`);

          // Retain each extracted item to Hindsight via API
          const hindsightUrl = pluginConfig.hindsightApiUrl || 'http://127.0.0.1:8888';
          const { default: http } = await import('node:http');

          for (const item of extractedItems) {
            const documentId = `reset-${sessionKey}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const retainPayload = JSON.stringify({
              items: [{
                content: item.summary,
                context: `before_reset extraction from session ${sessionKey}`,
                tags: [
                  ...(item.tags || []),
                  'source:before-reset',
                  'status:active'
                ]
              }],
              document_id: documentId
            });

            await new Promise<void>((resolve, reject) => {
              const url = new URL(`${hindsightUrl}/v1/default/banks/${bankId}/memories`);
              const reqH = http.request({
                hostname: url.hostname,
                port: url.port,
                path: url.pathname,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                timeout: 15000
              }, (res: any) => {
                let data = '';
                res.on('data', (chunk: any) => data += chunk);
                res.on('end', () => resolve());
              });
              reqH.on('error', reject);
              reqH.on('timeout', () => { reqH.destroy(); reject(new Error('timeout')); });
              reqH.write(retainPayload);
              reqH.end();
            });

            // Post to #memory-log Discord channel
            try {
              const discordToken = process.env.DISCORD_BOT_TOKEN;
              const memoryLogChannel = '1479663187354845348';
              if (discordToken) {
                const tagStr = (item.tags || []).join(', ');
                const logMsg = `🧠 **Memory Retained** (session reset)\n> ${item.summary.substring(0, 200)}\n\n**Tags:** \`${tagStr || 'none'}\`\n**Source:** \`${sessionKey}\`\n**Doc ID:** \`${documentId}\`\n\n_React 👎 to delete this memory_`;
                const discordPayload = JSON.stringify({ content: logMsg });
                const { default: https } = await import('node:https');
                const discordReq = https.request({
                  hostname: 'discord.com',
                  path: `/api/v10/channels/${memoryLogChannel}/messages`,
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bot ${discordToken}`,
                    'Content-Length': Buffer.byteLength(discordPayload)
                  },
                  timeout: 5000
                }, () => {});
                discordReq.on('error', () => {});
                discordReq.write(discordPayload);
                discordReq.end();
              }
            } catch {
              // Non-fatal
            }
          }

          console.log(`[Hindsight] before_reset: Retained ${extractedItems.length} insights to bank ${bankId}`);
        } catch (triageError: any) {
          console.error('[Hindsight] before_reset triage failed:', triageError.message || triageError);
          // Fallback: don't retain raw transcript — the nightly harvest will catch it
          console.log('[Hindsight] before_reset: Falling back to nightly harvest (no raw dump)');
        }
      } catch (error) {
        console.error('[Hindsight] before_reset error:', error);
      }
    });

    console.log('[Hindsight] Hooks registered (including before_reset)');
  } catch (error) {
    console.error('[Hindsight] Plugin loading error:', error);
    if (error instanceof Error) {
      console.error('[Hindsight] Error stack:', error.stack);
    }
    throw error;
  }
}

// Export client getter for tools
export function getClient() {
  return client;
}
