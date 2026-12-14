import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

function readEnv(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback;
}

export type LlmProviderMode = 'auto' | 'ollama' | 'openai' | 'gemini' | 'none';

export const config = {
  port: Number(readEnv('PORT', '4100')),
  host: readEnv('HOST', '127.0.0.1'),
  databaseUrl: readEnv(
    'DATABASE_URL',
    'postgres://spotify_merch:spotify_merch_dev@127.0.0.1:15432/spotify_merch',
  ),
  userAgent: 'Moose/0.2.0 (Boreal Elk Latent Discovery Engine; contact@borealelk.dev)',
  llm: {
    provider: readEnv('LLM_PROVIDER', 'auto') as LlmProviderMode,
    ollamaBaseUrl: readEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434'),
    ollamaModel: readEnv('OLLAMA_MODEL'),
    openaiBaseUrl: readEnv('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    openaiApiKey: readEnv('OPENAI_API_KEY'),
    openaiModel: readEnv('OPENAI_MODEL', 'gpt-4o-mini'),
    geminiApiKey: readEnv('GEMINI_API_KEY'),
    geminiModel: readEnv('GEMINI_MODEL', 'gemini-2.5-flash'),
  },
  providers: {
    youtubeApiKey: readEnv('YOUTUBE_API_KEY'),
    discogsToken: readEnv('DISCOGS_TOKEN'),
    ticketmasterApiKey: readEnv('TICKETMASTER_API_KEY'),
  },
};

export function resolveActiveLlmProvider(): 'ollama' | 'openai' | 'gemini' | 'none' {
  const mode = config.llm.provider;
  if (mode === 'none') return 'none';
  if (mode === 'ollama') return config.llm.ollamaModel ? 'ollama' : 'none';
  if (mode === 'openai') return config.llm.openaiApiKey ? 'openai' : 'none';
  if (mode === 'gemini') return config.llm.geminiApiKey ? 'gemini' : 'none';

  // auto mode: prefer local Ollama -> OpenAI-compatible -> Gemini -> none
  if (config.llm.ollamaModel) return 'ollama';
  if (config.llm.openaiApiKey) return 'openai';
  if (config.llm.geminiApiKey) return 'gemini';
  return 'none';
}

export function getProviderCapabilities() {
  return {
    wikipedia: true,
    reddit: true,
    shopify: true,
    musicbrainz: true,
    reverb: true,
    openLibrary: true,
    youtube: Boolean(config.providers.youtubeApiKey),
    llmExtractor: resolveActiveLlmProvider(),
    discogs: Boolean(config.providers.discogsToken),
    ticketmaster: Boolean(config.providers.ticketmasterApiKey),
  };
}
