import { anthropic, createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { Role } from '@knowsis/core';
import { APICallError, NoObjectGeneratedError, Output, generateText, type LanguageModel, type UserContent } from 'ai';
import { z } from 'zod';
import { type Connections, type ModelChoice, PROVIDERS, type ProviderId, type Roles, canRead, describeChoice } from './catalog.ts';

/** A PDF page as text plus an optional image, for models that cannot read PDF files. */
export type PdfPage = { page: number; text: string; image?: Uint8Array };

export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' }
  | { type: 'pdf'; data: Uint8Array; name: string; pages: PdfPage[] }
  /** A public YouTube video (or another video URL the model can fetch), optionally one window of it. */
  | { type: 'video'; url: string; start?: number; end?: number; audioOnly?: boolean };

export interface GenerateRequest<T> {
  role: Role;
  /** Names the call, such as 'handout.plan', for logs and recorded replies. */
  task: string;
  schema: z.ZodType<T>;
  system: string;
  content: Part[];
  signal?: AbortSignal;
}

export interface Answer<T> {
  data: T;
  /** The model that produced `data`. */
  model: ModelChoice;
  /** Set when the Role's model declined and another model answered; the Job log records it. */
  fellBack?: { from: ModelChoice; by: 'provider' | 'knowsis' };
  usage: { input: number; output: number };
}

/** A web page a provider's fetch tool returned the text of. A page cited later must be one of these. */
export const OpenedPage = z.object({
  url: z.url({ protocol: /^https?$/ }),
  title: z.string(),
  text: z.string().refine((s) => s.trim().length > 0),
});
export type OpenedPage = z.infer<typeof OpenedPage>;

export type BrowseRequest = Omit<GenerateRequest<never>, 'schema'>;

export interface Gateway {
  generate<T>(request: GenerateRequest<T>): Promise<Answer<T>>;
  /**
   * Lets the Role's model search and fetch the web with its provider's own tools, and answers the pages the fetch tool
   * returned text for, never an address the model only typed. Empty when that provider's tools do not return page
   * text, so a caller cannot check a claim against them. A gateway without this method offers no web tools.
   */
  browse?(request: BrowseRequest): Promise<Answer<OpenedPage[]>>;
}

export type Problem =
  | 'missing-key'
  | 'needs-local'
  | 'bad-key'
  | 'no-credit'
  | 'rate-limit'
  | 'no-model'
  | 'not-running'
  | 'offline'
  | 'provider-down'
  | 'refused'
  | 'bad-output'
  | 'unknown';

export class GatewayError extends Error {
  constructor(
    readonly problem: Problem,
    message: string,
    readonly provider: ProviderId,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export interface GatewayOptions {
  connections: Connections;
  roles: Roles;
  fallbacks?: Partial<Roles>;
  fetch?: typeof globalThis.fetch;
}

export function createGateway({ connections, roles, fallbacks = {}, fetch }: GatewayOptions): Gateway {
  async function call<T>(choice: ModelChoice, request: GenerateRequest<T>): Promise<Answer<T>> {
    let result;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await generateText({
          model: languageModel(choice, connections, fetch),
          system: request.system,
          messages: [{ role: 'user', content: toContent(request.content, choice) }],
          output: Output.object({ schema: request.schema }),
          providerOptions: providerOptions(choice),
          // Room for adaptive thinking plus the answer; page data itself is a few thousand tokens.
          maxOutputTokens: 32_000,
          maxRetries: 2,
          ...(request.signal ? { abortSignal: request.signal } : {}),
        });
        break;
      } catch (error) {
        if (!NoObjectGeneratedError.isInstance(error)) throw explain(error, choice);
        if (error.finishReason === 'content-filter') {
          throw new GatewayError('refused', `${describeChoice(choice)} declined this request.`, choice.provider);
        }
        // An answer that does not fit the schema is usually a one-off; ask once more before giving up.
        if (attempt < 2) continue;
        const cut = error.finishReason === 'length' ? ' It ran out of room before it finished.' : '';
        throw new GatewayError('bad-output', `${describeChoice(choice)} returned an answer in the wrong shape twice.${cut} Try again, or pick another model for this Role.`, choice.provider);
      }
    }
    if (result.finishReason === 'content-filter') {
      throw new GatewayError('refused', `${describeChoice(choice)} declined this request.`, choice.provider);
    }
    const served = servedByProviderFallback(result.providerMetadata);
    return {
      data: result.output,
      model: served ? { provider: choice.provider, model: served } : choice,
      ...(served ? { fellBack: { from: choice, by: 'provider' as const } } : {}),
      usage: { input: result.usage.inputTokens ?? 0, output: result.usage.outputTokens ?? 0 },
    };
  }

  return {
    async browse(request) {
      const choice = roles[request.role];
      const tools = webTools(choice);
      if (!tools) return { data: [], model: choice, usage: { input: 0, output: 0 } };
      try {
        const result = await generateText({
          model: languageModel(choice, connections, fetch),
          system: request.system,
          messages: [{ role: 'user', content: toContent(request.content, choice) }],
          tools,
          providerOptions: providerOptions(choice),
          maxOutputTokens: 8_000,
          maxRetries: 2,
          ...(request.signal ? { abortSignal: request.signal } : {}),
        });
        return { data: openedPages(result.steps.flatMap((step) => step.content)), model: choice, usage: { input: result.usage.inputTokens ?? 0, output: result.usage.outputTokens ?? 0 } };
      } catch (error) {
        throw explain(error, choice);
      }
    },
    async generate(request) {
      const primary = roles[request.role];
      try {
        return await call(primary, request);
      } catch (error) {
        const fallback = fallbacks[request.role];
        if (!(error instanceof GatewayError && error.problem === 'refused') || !fallback) throw error;
        const answer = await call(fallback, request);
        return { ...answer, fellBack: { from: primary, by: 'knowsis' } };
      }
    },
  };
}

// Only Anthropic's fetch tool hands the page text back. Google's and OpenAI's tools give addresses only, and a claim
// cannot be checked against a page the verifier cannot read, so those providers get no web tools.
function webTools(choice: ModelChoice) {
  if (choice.provider !== 'anthropic') return undefined;
  return {
    web_search: anthropic.tools.webSearch_20250305({ maxUses: 5 }),
    web_fetch: anthropic.tools.webFetch_20250910({ maxUses: 6, maxContentTokens: 10_000 }),
  };
}

export function openedPages(parts: ReadonlyArray<{ type: string; toolName?: string; output?: unknown }>): OpenedPage[] {
  const pages = new Map<string, OpenedPage>();
  for (const part of parts) {
    if (part.type !== 'tool-result' || part.toolName !== 'web_fetch') continue;
    const fetched = part.output as
      | { type?: string; url?: string; content?: { title?: unknown; source?: { type?: string; data?: unknown } | null } | null }
      | null
      | undefined;
    // A failed fetch has no content, and a PDF comes back as base64 with no text to show a verifier.
    if (fetched?.type !== 'web_fetch_result' || fetched.content?.source?.type !== 'text') continue;
    const title = typeof fetched.content.title === 'string' ? fetched.content.title.trim() : '';
    const page = OpenedPage.safeParse({ url: fetched.url, title: title || fetched.url, text: fetched.content.source.data });
    if (page.success && !pages.has(page.data.url)) pages.set(page.data.url, page.data);
  }
  return [...pages.values()];
}

// Anthropic's server-side fallback answers in the same call; usage.iterations names the model that served it.
function servedByProviderFallback(metadata: unknown): string | undefined {
  const iterations = (metadata as { anthropic?: { iterations?: Array<{ type: string; model?: string }> } })
    ?.anthropic?.iterations;
  return iterations?.find((step) => step.type === 'fallback_message')?.model;
}

export function languageModel(choice: ModelChoice, connections: Connections, fetch?: typeof globalThis.fetch): LanguageModel {
  const withFetch = fetch ? { fetch } : {};
  const key = (provider: 'anthropic' | 'google' | 'openai' | 'openrouter') => {
    const apiKey = connections[provider]?.apiKey;
    if (!apiKey) {
      throw new GatewayError('missing-key', `Add a ${PROVIDERS[provider]} key in AI connections to use ${describeChoice(choice)}.`, provider);
    }
    return apiKey;
  };
  switch (choice.provider) {
    case 'anthropic':
      return createAnthropic({
        apiKey: key('anthropic'),
        // The Anthropic API answers browsers only with this header; the key stays in this device's browser.
        headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
        ...withFetch,
      })(choice.model);
    case 'google':
      return createGoogleGenerativeAI({ apiKey: key('google'), ...withFetch })(choice.model);
    case 'openai':
      return createOpenAI({ apiKey: key('openai'), ...withFetch })(choice.model);
    case 'openrouter':
      return createOpenAICompatible({
        name: 'openrouter',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: key('openrouter'),
        supportsStructuredOutputs: true,
        ...withFetch,
      })(choice.model);
    case 'local': {
      const baseURL = connections.local?.baseURL;
      if (!baseURL) {
        throw new GatewayError('missing-key', `Add the address of your local model server in AI connections to use ${choice.model}.`, 'local');
      }
      return createOpenAICompatible({ name: 'local', baseURL, supportsStructuredOutputs: true, ...withFetch })(choice.model);
    }
    case 'companion':
      throw new GatewayError('needs-local', `${describeChoice(choice)} runs in Knowsis Local, through the Companion.`, 'companion');
  }
}

function providerOptions(choice: ModelChoice) {
  const { effort } = choice;
  switch (choice.provider) {
    case 'anthropic':
      // 'default' lets the API retry a classifier refusal on the Claude model Anthropic recommends for it.
      return { anthropic: { fallbacks: 'default' as const, ...(effort ? { effort } : {}) } };
    case 'google':
      // Gemini 4 models take low, medium and high.
      return effort ? { google: { thinkingConfig: { thinkingLevel: effort === 'low' || effort === 'medium' ? effort : ('high' as const) } } } : {};
    case 'openai':
      return effort ? { openai: { reasoningEffort: effort } } : {};
    default:
      return {};
  }
}

// Models that cannot read a PDF (local servers among them) get each page's text, plus its image when they can see.
export function toContent(parts: Part[], choice: ModelChoice): UserContent {
  return parts.flatMap((part): Exclude<UserContent, string> => {
    switch (part.type) {
      case 'text':
        return [{ type: 'text', text: part.text }];
      case 'image':
        return [{ type: 'file', data: part.data, mediaType: part.mediaType }];
      case 'video': {
        if (!canRead(choice, 'youtube')) {
          throw new GatewayError('unknown', `${describeChoice(choice)} cannot watch YouTube videos. Pick a Gemini model for the transcriber.`, choice.provider);
        }
        const window = {
          ...(part.start !== undefined ? { startOffset: `${Math.floor(part.start)}s` } : {}),
          ...(part.end !== undefined ? { endOffset: `${Math.ceil(part.end)}s` } : {}),
        };
        // Audio alone is enough to transcribe and costs a fraction of the video frames.
        const videoMetadata = part.audioOnly ? { ...window, contentLayers: ['AUDIO' as const] } : { ...window, fps: 0.5 };
        return [
          {
            type: 'file',
            data: new URL(part.url),
            mediaType: 'video/mp4',
            providerOptions: { google: { videoMetadata, mediaResolution: { level: 'MEDIA_RESOLUTION_LOW' as const } } },
          },
        ];
      }
      case 'pdf': {
        if (canRead(choice, 'pdf')) return [{ type: 'file', data: part.data, mediaType: 'application/pdf', filename: part.name }];
        const sees = canRead(choice, 'image');
        return part.pages.flatMap((p) => [
          { type: 'text' as const, text: `--- ${part.name}, PDF page ${p.page} ---\n${p.text.trim() || '(no text layer)'}` },
          ...(sees && p.image ? [{ type: 'file' as const, data: p.image, mediaType: 'image/jpeg' }] : []),
        ]);
      }
    }
  });
}

const BILLING: Partial<Record<ProviderId, string>> = {
  anthropic: 'console.anthropic.com/settings/billing',
  google: 'aistudio.google.com/usage',
  openai: 'platform.openai.com/settings/organization/billing',
  openrouter: 'openrouter.ai/settings/credits',
};

/** Turns a provider or network failure into a plain-language GatewayError. Never includes the key. */
export function explain(error: unknown, choice: ModelChoice): GatewayError {
  if (error instanceof GatewayError) return error;
  const { provider } = choice;
  const name = PROVIDERS[provider];
  const apiError = APICallError.isInstance(error)
    ? error
    : APICallError.isInstance((error as { lastError?: unknown })?.lastError)
      ? ((error as { lastError: APICallError }).lastError)
      : undefined;
  // A failed fetch (server down, blocked by the browser, no internet) has no HTTP status.
  if (!apiError || apiError.statusCode == null) {
    if (provider === 'local') {
      return new GatewayError(
        'not-running',
        'No model server answered at that address. Start Ollama or LM Studio, and allow this page to reach it (for Ollama, set OLLAMA_ORIGINS).',
        provider,
      );
    }
    return new GatewayError('offline', `Could not reach ${name}. Check your internet connection and try again.`, provider);
  }
  const status = apiError.statusCode;
  const body = (apiError.responseBody ?? '').toLowerCase();
  const billing = BILLING[provider] ? ` Add credit at ${BILLING[provider]}.` : '';
  if (status === 402 || body.includes('credit balance') || body.includes('insufficient_quota') || body.includes('billing')) {
    return new GatewayError('no-credit', `${name} says this account has no credit left.${billing}`, provider);
  }
  if (status === 401 || status === 403 || body.includes('api key not valid') || body.includes('api_key_invalid') || body.includes('invalid x-api-key')) {
    return new GatewayError('bad-key', `${name} did not accept this key. Copy the whole key again and save it.`, provider);
  }
  if (status === 429) {
    const quota = body.includes('quota') || body.includes('resource_exhausted');
    return new GatewayError(
      quota ? 'no-credit' : 'rate-limit',
      quota ? `This ${name} key has used up its quota for now.${billing}` : `${name} is limiting requests right now. Wait a minute and try again.`,
      provider,
    );
  }
  if (status === 404) {
    return new GatewayError('no-model', `${name} has no model called ${choice.model} for this key. Pick another model for this Role.`, provider);
  }
  if (status >= 500) {
    return new GatewayError('provider-down', `${name} is busy or having problems (error ${status}). Try again in a few minutes.`, provider);
  }
  return new GatewayError('unknown', `${name} returned an error (${status}).`, provider);
}
