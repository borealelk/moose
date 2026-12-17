import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

function readEnv(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback;
}

export type LlmProviderMode = 'ollama' | 'openai' | 'gemini' | 'none';

// Credentials may be inherited from the shell. Only a named provider opts in.
export function providerMode(value?: string): LlmProviderMode {
  switch (value?.trim()) {
    case 'ollama': return 'ollama';
    case 'openai': return 'openai';
    case 'gemini': return 'gemini';
    default: return 'none';
  }
}

export const config = {
  port: Number(readEnv('PORT', '4100')),
  host: readEnv('HOST', '127.0.0.1'),
  databaseUrl: readEnv(
    'DATABASE_URL',
    'postgres://moose:moose_dev@127.0.0.1:15433/moose',
  ),
  userAgent: 'Moose/0.2.0 (Boreal Elk Latent Discovery Engine; contact@borealelk.dev)',
  llm: {
    provider: providerMode(process.env.LLM_PROVIDER),
    ollamaBaseUrl: readEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434'),
    ollamaModel: readEnv('OLLAMA_MODEL'),
    openaiBaseUrl: readEnv('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    openaiApiKey: readEnv('OPENAI_API_KEY'),
    openaiModel: readEnv('OPENAI_MODEL', 'gpt-4o-mini'),
    geminiApiKey: readEnv('GEMINI_API_KEY'),
    geminiModel: readEnv('GEMINI_MODEL', 'gemini-2.5-flash'),
  },
  providers: {
    geniusAccessToken: readEnv('GENIUS_ACCESS_TOKEN'),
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
    genius: Boolean(config.providers.geniusAccessToken),
    youtube: Boolean(config.providers.youtubeApiKey),
    llmExtractor: resolveActiveLlmProvider(),
    discogs: Boolean(config.providers.discogsToken),
    ticketmaster: Boolean(config.providers.ticketmasterApiKey),
  };
}
