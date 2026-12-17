import type {
  LanguageModelV2,
  LanguageModelV2Content,
  LanguageModelV2CallOptions,
  LanguageModelV2CallWarning,
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import type { Resolved } from './resolve.ts'
import { diagnoseBackend, probeBackend, resolveBackend, type Scope } from './resolve.ts'
import { shutdown } from './launch.ts'
import { serialize } from './hosted.ts'
import type { Prefer, Server } from './types.ts'
import { cliById, cliGenerate, cliStream } from './clis.ts'

function chatEndpoint(server: Server, backend: string): string {
  if (server.native === 'ollama') return `${server.baseURL}/v1/chat/completions`
  if (backend === 'pollinations') return server.baseURL
  return `${server.baseURL}/chat/completions`
}

interface OaiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type OaiPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

interface OaiMessage {
  role: string
  content: string | OaiPart[]
  tool_calls?: OaiToolCall[]
  tool_call_id?: string
}

/** An image as a URL a chat API takes: a link stays a link, bytes become a data URL. */
function imageURL(data: URL | Uint8Array | string, mediaType: string): string {
  if (data instanceof URL) return data.href
  if (typeof data === 'string') return /^(https?|data):/.test(data) ? data : `data:${mediaType};base64,${data}`
  return `data:${mediaType};base64,${Buffer.from(data).toString('base64')}`
}

export function toMessages(prompt: LanguageModelV2CallOptions['prompt']): {
  messages: OaiMessage[]
  warnings: LanguageModelV2CallWarning[]
} {
  const warnings: LanguageModelV2CallWarning[] = []
  const messages: OaiMessage[] = []

  for (const m of prompt) {
    if (m.role === 'system') {
      messages.push({ role: 'system', content: m.content })
      continue
    }
    if (m.role === 'tool') {
      // A chat API's tool message is text only: a picture a tool returned follows as the user's, so a vision model sees it.
      const pictures: OaiPart[] = []
      for (const p of m.content) {
        messages.push({ role: 'tool', tool_call_id: p.toolCallId, content: outputText(p.output) })
        for (const v of p.output?.type === 'content' ? p.output.value : [])
          if (v.type === 'media' && v.mediaType.startsWith('image/'))
            pictures.push({ type: 'image_url', image_url: { url: imageURL(v.data, v.mediaType) } })
      }
      if (pictures.length) messages.push({ role: 'user', content: [{ type: 'text', text: `The picture${pictures.length > 1 ? 's' : ''} the tool returned, part of its result and not a new message from the user: carry on with the task.` }, ...pictures] })
      continue
    }
    const calls: OaiToolCall[] = []
    // A user image goes as an OpenAI image part, so a vision model sees it.
    const images: OaiPart[] = []
    const text = m.content
      .map((p) => {
        if (p.type === 'text') return p.text
        if (p.type === 'file' && m.role === 'user' && p.mediaType.startsWith('image/')) {
          images.push({ type: 'image_url', image_url: { url: imageURL(p.data, p.mediaType) } })
          return ''
        }
        if (p.type === 'tool-call') {
          calls.push({
            id: p.toolCallId,
            type: 'function',
            function: {
              name: p.toolName,
              arguments: typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {}),
            },
          })
          return ''
        }
        // Thinking is the model's own and not sent back (navi MOD-52).
        if (p.type !== 'reasoning') warnings.push({ type: 'other', message: `dropped unsupported ${p.type} part` })
        return ''
      })
      .join('')
    // An assistant turn that only called a tool still has to appear in history,
    // or the tool result that follows refers to a call the model never made.
    if (calls.length) messages.push({ role: m.role, content: text, tool_calls: calls })
    else if (images.length) messages.push({ role: m.role, content: [...(text ? [{ type: 'text' as const, text }] : []), ...images] })
    else if (text) messages.push({ role: m.role, content: text })
  }
  return { messages, warnings }
}

/**
 * The AI SDK does not prompt-engineer JSON on the provider's behalf — it sends
 * responseFormat and expects the backend to constrain decoding. Every
 * OpenAI-shaped server we talk to takes response_format, so pass it through:
 * with a schema the output cannot be malformed, which beats parse-and-retry.
 */
function responseFormat(o: LanguageModelV2CallOptions) {
  if (o.responseFormat?.type !== 'json') return undefined
  const { schema, name } = o.responseFormat
  if (!schema) return { type: 'json_object' as const }
  return {
    type: 'json_schema' as const,
    json_schema: { name: name ?? 'response', strict: true, schema },
  }
}

/** The AI SDK's tool-result output is a tagged union; the wire wants a string. */
function outputText(output: any): string {
  if (output == null) return ''
  if (output.type === 'text' || output.type === 'error-text') return String(output.value)
  // Its pictures go in a message of their own (toMessages); here, its words.
  if (output.type === 'content')
    return output.value.map((v: any) => (v.type === 'text' ? v.text : `[${v.mediaType} sent below]`)).join('\n')
  return JSON.stringify(output.value ?? output)
}

export function toolsPayload(tools: readonly any[]): unknown[] {
  return tools
    .filter((t) => t.type === 'function')
    .map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description && { description: t.description }),
        parameters: t.inputSchema,
      },
    }))
}

export function fromChoice(choice: any): LanguageModelV2Content[] {
  const calls = choice?.message?.tool_calls ?? []
  if (calls.length)
    return calls.map((c: any) => ({
      type: 'tool-call' as const,
      toolCallId: c.id,
      toolName: c.function?.name,
      // Raw JSON text, not parsed: the SDK validates it against the tool schema.
      input: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
    }))
  const thought = reasoningOf(choice?.message)
  return [...(thought ? [{ type: 'reasoning' as const, text: thought }] : []), { type: 'text' as const, text: choice?.message?.content ?? '' }]
}

/** Thinking a server sends apart from the answer (navi MOD-52): vLLM-style servers name it reasoning_content, others reasoning. */
function reasoningOf(m: any): string {
  const r = m?.reasoning_content ?? m?.reasoning
  return typeof r === 'string' ? r : ''
}

/**
 * What a request adds when `think` is false: the switch that asks a reasoning
 * model not to think, where its server has one. Nothing otherwise, so every
 * model thinks as its server would (navi MOD-50).
 *
 * Measured on ollama 0.32.15 / qwen3.5:2b: reasoning_effort 'none' is the only
 * knob that works there — `think: false` is silently ignored on the
 * OpenAI-shaped endpoint. Ollama and custom endpoints are asked: a custom
 * endpoint is usually a self-hosted open model (Darkbloom serving Qwen3.8
 * thinks unless sent 'none'). Measured 2026-11 on Anthropic's compatibility
 * layer: reasoning_effort is ignored, Claude Sonnet 5.5 thinks unless sent
 * `thinking: {type: "between_tools"}`, and models that cannot stop thinking
 * (Opus 5.5) refuse that with a 400. One that refuses the field is asked
 * again without it (see send).
 */
export function thinkingOff(server: Server, think: boolean | undefined): Record<string, unknown> {
  if (think !== false) return {}
  if (server.native === 'ollama' || server.custom) return { reasoning_effort: 'none' }
  if (server.backend === 'anthropic') return { thinking: { type: 'between_tools' } }
  return {}
}

/** `think` for one call: the caller's `providerOptions.neorouter.think` wins over the model's own (navi MOD-53). */
function thinkFor(o: LanguageModelV2CallOptions, own: boolean | undefined): boolean | undefined {
  const asked = (o.providerOptions?.neorouter as { think?: unknown } | undefined)?.think
  return typeof asked === 'boolean' ? asked : own
}

function body(o: LanguageModelV2CallOptions, r: Resolved, stream: boolean, think?: boolean) {
  const { messages, warnings } = toMessages(o.prompt)
  const tools = o.tools?.length ? toolsPayload(o.tools) : undefined
  return {
    warnings,
    payload: {
      model: r.modelId,
      messages,
      stream,
      // Without it a stream ends with no token counts at all.
      ...(stream && { stream_options: { include_usage: true } }),
      ...(o.maxOutputTokens != null && { max_tokens: o.maxOutputTokens }),
      ...(o.temperature != null && { temperature: o.temperature }),
      ...(o.topP != null && { top_p: o.topP }),
      ...(o.stopSequences?.length && { stop: o.stopSequences }),
      ...(tools?.length && { tools }),
      ...(tools?.length && (o.toolChoice?.type === 'required' || o.toolChoice?.type === 'none') && { tool_choice: o.toolChoice.type }),
      ...thinkingOff(r.server, thinkFor(o, think)),
      ...(responseFormat(o) && { response_format: responseFormat(o) }),
      // Pollinations asks callers to identify themselves; harmless elsewhere.
      ...(r.backend === 'pollinations' && { referrer: 'neorouter' }),
    },
  }
}

/** An OpenAI-style usage object as the SDK's; cached prompt tokens are part of the prompt's. */
function usageOf(u: any): LanguageModelV2Usage {
  const cached = u?.prompt_tokens_details?.cached_tokens
  // Part of completion_tokens already, as servers count them (navi MOD-54).
  const thought = u?.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: u?.prompt_tokens,
    outputTokens: u?.completion_tokens,
    totalTokens: u?.total_tokens,
    ...(typeof cached === 'number' && { cachedInputTokens: cached }),
    ...(typeof thought === 'number' && { reasoningTokens: thought }),
  }
}

function metadata(r: Resolved) {
  return {
    neorouter: {
      backend: r.backend,
      rung: r.rung,
      local: r.local,
      contextWindow: r.contextWindow,
      reason: r.reason,
      rejected: r.rejected,
      ...(r.pid != null && { pid: r.pid }),
      ...(r.coldStartMs != null && { coldStartMs: r.coldStartMs }),
    },
  } as any
}

const FINISH: Record<string, LanguageModelV2FinishReason> = {
  stop: 'stop',
  length: 'length',
  content_filter: 'content-filter',
  tool_calls: 'tool-calls',
}

/** Keyless endpoints return 402/429/5xx unpredictably under load; 529 is Anthropic's "overloaded". */
const TRANSIENT = new Set([402, 408, 409, 425, 429, 500, 502, 503, 504, 529])

/**
 * What went wrong with a call, in kinds a caller can act on (MOD-41):
 * a backup answers for any of them but `request`, which is the request's own
 * fault and would fail the same way anywhere (MOD-40).
 */
export type Trouble = 'unreachable' | 'key' | 'gone' | 'busy' | 'loading' | 'credit' | 'server' | 'request'

const LOADING = /not (yet )?loaded|no model (is )?loaded|model is loading|loading model|still loading|warming up|not ready/i
const GONE = /model[^.]{0,40}(not found|does not exist|doesn'?t exist|unknown|not available|unavailable|not served)|no such model|unknown model/i
const BUSY = /capacity|queue[ _-]?full|queuefull|overload|too many requests|busy|rate[ _-]?limit/i

/** The kind of trouble a status and body mean (MOD-41); no status is a server not reached. */
export function troubleOf(status: number | undefined, body = ''): Trouble {
  if (status === undefined) return 'unreachable'
  if (LOADING.test(body)) return 'loading'
  if (status === 401 || status === 403) return 'key'
  if (status === 402) return 'credit'
  if (status === 404 || GONE.test(body)) return 'gone'
  if (status === 429 || status === 503 || status === 529 || BUSY.test(body)) return 'busy'
  if (status >= 500 || status === 408 || status === 425) return 'server'
  return 'request'
}

/** A body's own short account of itself: an OpenAI- or Anthropic-shaped error's words and code, or its first words. */
export function detailOf(status: number | undefined, body: string): string {
  let said = ''
  try {
    const j = JSON.parse(body)
    const e = typeof j?.error === 'object' && j.error ? j.error : j
    const words = [e?.message, typeof j?.error === 'string' ? j.error : undefined, j?.detail].find((w) => typeof w === 'string' && w.trim())
    const code = [e?.code, e?.type].find((c) => typeof c === 'string' && c && c !== words)
    said = [words, code && `(${code})`].filter(Boolean).join(' ')
  } catch {
    said = body
  }
  said = said.replace(/\s+/g, ' ').trim()
  if (said.length > 80) said = `${said.slice(0, 79)}…`
  return [status, said].filter((x) => x !== undefined && x !== '').join(' ')
}

/**
 * A call that failed after its retries, with what kind of trouble it was
 * (MOD-41). The message stays as it was; `detail` is the short status and
 * the server's own words, without the URL.
 */
export class CallError extends Error {
  constructor(
    message: string,
    readonly trouble: Trouble,
    readonly detail: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'CallError'
  }
}

/**
 * Aborts only while waiting for response headers, then disarms — so a slow
 * generation streams for as long as it likes, but an endpoint that accepts the
 * connection and never answers cannot hang the caller forever. Local servers get
 * no deadline: a cold model load legitimately takes over a minute. The caller's
 * own signal (the AI SDK's abortSignal) stays armed for the whole body, so
 * giving up on an answer also stops the backend generating it.
 */
async function fetchWithHeaderDeadline(
  url: string,
  payload: unknown,
  ms: number | null,
  auth?: string,
  caller?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = ms == null ? null : setTimeout(() => ctrl.abort(), ms)
  try {
    return await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(auth && { authorization: `Bearer ${auth}` }),
      },
      body: JSON.stringify(payload),
      signal: caller ? AbortSignal.any([ctrl.signal, caller]) : ctrl.signal,
    })
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const HOSTED_HEADER_TIMEOUT_MS = 30_000

async function send(
  url: string,
  payload: unknown,
  hosted: boolean,
  auth?: string,
  caller?: AbortSignal,
  attempt = 0,
  retries = 3,
): Promise<Response> {
  if (process.env.NEOROUTER_DEBUG) console.error('POST', url, JSON.stringify(payload))
  let res: Response
  try {
    res = await fetchWithHeaderDeadline(url, payload, hosted ? HOSTED_HEADER_TIMEOUT_MS : null, auth, caller)
  } catch (e) {
    // Cancelled by the caller: retrying would only start the answer they abandoned.
    if (caller?.aborted) throw e
    if (hosted && attempt < retries) {
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt))
      return send(url, payload, hosted, auth, caller, attempt + 1, retries)
    }
    const cause = (e as { cause?: { code?: string } })?.cause?.code
    const why = cause === 'ECONNREFUSED' ? 'connection refused' : cause === 'ENOTFOUND' ? 'no such host' : e instanceof Error && e.name === 'AbortError' ? 'no answer in time' : 'no answer'
    throw new CallError(`neorouter: ${url} did not respond (${String(e)})`, 'unreachable', why)
  }
  if (res.ok) return res
  if (TRANSIENT.has(res.status) && attempt < retries) {
    // Seconds, not milliseconds: a fast retry re-enters a queue we just filled.
    await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt))
    return send(url, payload, hosted, auth, caller, attempt + 1, retries)
  }
  const text = await res.text()
  // A strict server may refuse a field it does not know; the switch that
  // turns thinking off is only ever a hint, so ask once more without it.
  const p = payload as { reasoning_effort?: string; thinking?: unknown; stream_options?: unknown }
  if (res.status === 400 && p?.reasoning_effort && /reasoning/i.test(text)) {
    const { reasoning_effort: _, ...rest } = p
    return send(url, rest, hosted, auth, caller, attempt, retries)
  }
  if (res.status === 400 && p?.thinking && /thinking/i.test(text)) {
    const { thinking: _, ...rest } = p
    return send(url, rest, hosted, auth, caller, attempt)
  }
  // So is asking for token counts on a stream.
  if (res.status === 400 && p?.stream_options && /stream_options|include_usage/i.test(text)) {
    const { stream_options: _, ...rest } = p
    return send(url, rest, hosted, auth, caller, attempt, retries)
  }
  throw new CallError(`neorouter: ${url} responded ${res.status} ${text}`, troubleOf(res.status, text), detailOf(res.status, text), res.status)
}

/**
 * Only the anonymous tier needs pacing. OpenRouter is authenticated and takes
 * concurrent requests, so serialising it would cost 3s a call for nothing.
 */
function post(url: string, payload: unknown, r: Resolved, caller?: AbortSignal, retries = 3): Promise<Response> {
  // A custom endpoint on this computer is still often a busy shared server (MOD-20).
  const hosted = !r.local || !!r.server.custom
  const auth = r.server.auth
  const paced = hosted && r.backend === 'pollinations'
  return paced
    ? serialize(() => send(url, payload, true, auth, caller, 0, retries))
    : send(url, payload, hosted, auth, caller, 0, retries)
}

/**
 * How many times a call is tried again after trouble: three, unless the
 * caller says otherwise with `providerOptions.neorouter.retries` (MOD-42).
 */
export function retriesOf(o: LanguageModelV2CallOptions): number {
  const n = (o.providerOptions?.neorouter as { retries?: unknown } | undefined)?.retries
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 3
}

class AutoModel implements LanguageModelV2 {
  readonly specificationVersion = 'v2' as const
  readonly supportedUrls = {}
  /** Read by navi's harness: tool calls arrive in the stream, so it need not fake one. */
  readonly streamsToolCalls = true
  private resolution: Resolved | null = null

  constructor(
    private readonly prefer?: Prefer,
    private readonly think?: boolean,
    private readonly remote?: boolean,
    private readonly pinned?: string,
    private readonly scope?: Scope,
    private readonly target?: string,
  ) {}

  get provider() {
    return this.resolution ? `neorouter:${this.resolution.backend}` : 'neorouter'
  }

  get modelId() {
    return this.resolution?.modelId ?? 'auto'
  }

  private async ready(): Promise<Resolved> {
    return (this.resolution ??= await resolveBackend(this.prefer, this.remote, this.pinned, this.scope, this.target))
  }

  async doGenerate(options: LanguageModelV2CallOptions) {
    const r = await this.ready()
    if (r.server.cli) return cliGenerate(cliById(r.server.cli)!, options, r, thinkFor(options, this.think), metadata(r))
    const { payload, warnings } = body(options, r, false, this.think)
    const res = await post(chatEndpoint(r.server, r.backend), payload, r, options.abortSignal, retriesOf(options))
    const json = (await res.json()) as any
    const choice = json.choices?.[0]
    return {
      content: fromChoice(choice),
      finishReason: FINISH[choice?.finish_reason] ?? 'unknown',
      usage: usageOf(json.usage),
      providerMetadata: metadata(r),
      response: { id: json.id, modelId: json.model ?? r.modelId },
      warnings,
    }
  }

  private async simulateStream(options: LanguageModelV2CallOptions) {
    const generated = await this.doGenerate(options)
    const text = generated.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    const id = 'txt-0'
    const stream = new ReadableStream<LanguageModelV2StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: generated.warnings })
        controller.enqueue({ type: 'response-metadata', modelId: generated.response?.modelId })
        controller.enqueue({ type: 'text-start', id })
        for (const chunk of text.match(/\s*\S+/g) ?? [])
          controller.enqueue({ type: 'text-delta', id, delta: chunk })
        controller.enqueue({ type: 'text-end', id })
        controller.enqueue({
          type: 'finish',
          finishReason: generated.finishReason,
          usage: generated.usage,
          providerMetadata: generated.providerMetadata,
        })
        controller.close()
      },
    })
    return { stream }
  }

  async doStream(options: LanguageModelV2CallOptions) {
    const r = await this.ready()
    if (r.server.cli) return cliStream(cliById(r.server.cli)!, options, r, thinkFor(options, this.think), metadata(r))
    // The keyless tier accepts `stream: true` and then never sends headers, so
    // on that rung we generate once and emit the result as deltas. Callers get
    // a working stream instead of a hang; only the token-by-token pacing is lost.
    // Only the keyless tier accepts `stream: true` and then never sends headers;
    // an authenticated backend streams properly and should not be faked.
    if (r.backend === 'pollinations') return this.simulateStream(options)
    const { payload, warnings } = body(options, r, true, this.think)
    const res = await post(chatEndpoint(r.server, r.backend), payload, r, options.abortSignal, retriesOf(options))
    const parts = sseParts(res.body as AsyncIterable<Uint8Array>, metadata(r))
    const stream = new ReadableStream<LanguageModelV2StreamPart>({
      async start(controller) {
        controller.enqueue({ type: 'stream-start', warnings })
        controller.enqueue({ type: 'response-metadata', modelId: r.modelId })
        for await (const part of parts) controller.enqueue(part)
        controller.close()
      },
    })

    return { stream }
  }
}

/**
 * An OpenAI-style server-sent event stream as AI SDK stream parts: text as it
 * arrives, then any tool calls, then the finish.
 */
export async function* sseParts(
  body: AsyncIterable<Uint8Array>,
  providerMetadata?: ReturnType<typeof metadata>,
): AsyncGenerator<LanguageModelV2StreamPart> {
  const id = 'txt-0'
  const think = 'reasoning-0'
  let thinking = false
  yield { type: 'text-start', id }
  let finishReason: LanguageModelV2FinishReason = 'stop'
  let usage: LanguageModelV2Usage = {
    inputTokens: undefined,
    outputTokens: undefined,
    totalTokens: undefined,
  }
  let buffer = ''
  // Tool calls arrive as fragments keyed by index: the id and name once, the
  // JSON arguments in pieces. They are only complete at the end.
  const calls = new Map<number, { id: string; name: string; args: string }>()
  for await (const chunk of body) {
    buffer += Buffer.from(chunk).toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let json: any
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      const choice = json.choices?.[0]
      // Thinking goes on as reasoning, never as answer text (navi MOD-52).
      const thought = reasoningOf(choice?.delta)
      if (thought) {
        if (!thinking) yield { type: 'reasoning-start', id: think }
        thinking = true
        yield { type: 'reasoning-delta', id: think, delta: thought }
      }
      const delta = choice?.delta?.content
      if (delta && thinking) {
        yield { type: 'reasoning-end', id: think }
        thinking = false
      }
      if (delta) yield { type: 'text-delta', id, delta }
      for (const t of choice?.delta?.tool_calls ?? []) {
        const call = calls.get(t.index ?? 0) ?? { id: '', name: '', args: '' }
        if (t.id) call.id = t.id
        if (t.function?.name) call.name += t.function.name
        if (t.function?.arguments) call.args += t.function.arguments
        calls.set(t.index ?? 0, call)
      }
      if (choice?.finish_reason) finishReason = FINISH[choice.finish_reason] ?? 'unknown'
      if (json.usage) usage = usageOf(json.usage)
    }
  }
  if (thinking) yield { type: 'reasoning-end', id: think }
  yield { type: 'text-end', id }
  for (const [i, c] of calls)
    yield { type: 'tool-call', toolCallId: c.id || `call-${i}`, toolName: c.name, input: c.args || '{}' }
  // Some servers end a tool-calling turn with 'stop'; the SDK only runs tools on 'tool-calls'.
  if (calls.size) finishReason = 'tool-calls'
  yield { type: 'finish', finishReason, usage, providerMetadata }
}

export interface AutoOptions {
  /** 'fast' picks the smallest usable model instead of the largest that fits. */
  prefer?: Prefer
  /** false asks a reasoning model to skip thinking; left out, it thinks as its server would (navi MOD-50). */
  think?: boolean
  /** true tries the hosted rung before the local ones, still falling back. */
  remote?: boolean
  /** Pin an exact model id instead of letting neorouter rank. */
  model?: string
  /** Restrict resolution to one class of backend, for chain callers. */
  scope?: Scope
  /**
   * A provider id or custom endpoint name: resolve to that server and nothing
   * else. With `model`, that model must be in its list.
   */
  provider?: string
}

export function auto(options: AutoOptions = {}): LanguageModelV2 {
  return new AutoModel(options.prefer, options.think, options.remote, options.model, options.scope, options.provider)
}

/**
 * What auto(options) resolves to, or null when it cannot — without making a
 * call. Memoised with it, so the model then built costs no second lookup.
 */
export function probe(options: AutoOptions = {}) {
  return probeBackend(options.prefer, options.remote, options.model, options.scope, options.provider)
}

/** Where a chat request for auto(options) goes, for a caller that sends it itself. */
export interface Route {
  url: string
  /** Carries the key when the backend needs one. Never log these. */
  headers: Record<string, string>
  /** The model id the backend knows. */
  model: string
  backend: string
  local: boolean
  /** Fields neorouter would add to the body itself: the switch that turns thinking off. */
  extra: Record<string, unknown>
}

/** The chat endpoint auto(options) would call, or null when it resolves to nothing. */
export async function route(options: AutoOptions = {}): Promise<Route | null> {
  const r = await probe(options)
  // A command has no endpoint to send a request to (SRV-11).
  if (!r || r.server.cli) return null
  return {
    url: chatEndpoint(r.server, r.backend),
    headers: { 'content-type': 'application/json', ...(r.server.auth && { authorization: `Bearer ${r.server.auth}` }) },
    model: r.modelId,
    backend: r.backend,
    local: r.local,
    extra: thinkingOff(r.server, options.think),
  }
}

/** Why probe(options) is null, or null when it resolves (MOD-21). */
export function diagnose(options: AutoOptions = {}) {
  return diagnoseBackend(options.prefer, options.remote, options.model, options.scope, options.provider)
}

auto.shutdown = shutdown
