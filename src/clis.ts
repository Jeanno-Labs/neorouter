import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type {
  LanguageModelV2CallOptions,
  LanguageModelV2CallWarning,
  LanguageModelV2Content,
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import { close, keep, take, type Run } from './live.ts'
import { CallError, troubleOf, type Trouble } from './provider.ts'
import type { Failed, Resolved } from './resolve.ts'

/**
 * The `claude` (Claude Code) and `codex` (Codex CLI) commands as backends
 * (navi MOD-60): a call runs the command on the user's own login, so
 * a subscription answers where there is no key and no local model.
 *
 * navi is the agent: the command must never run a tool of its own. Its tools
 * are switched off, its sandbox is read-only, it runs in an empty directory,
 * and navi's tools are described in the system prompt and called back in
 * blocks of text, which become the SDK's tool calls (MOD-62, MOD-65).
 */
export interface Cli {
  id: 'claude' | 'codex'
  /** The product, for "sonnet on Claude Code". */
  name: string
  /** What setup lists it as (SET-36). */
  brand: string
  /** Whose login pays: said where the backend answering is announced. */
  login: string
  /** Logs in, interactively, in a terminal (SET-38). */
  loginCommand: string[]
  /** Exits 0 when logged in; costs no quota. */
  statusCommand: string[]
  /** Variables that would bill an API key instead of the login. */
  unset: string[]
  contextWindow: number
}

export const CLIS: Cli[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    brand: 'Claude',
    login: 'your Claude Code login',
    loginCommand: ['claude', 'auth', 'login'],
    statusCommand: ['claude', 'auth', 'status'],
    // CLAUDECODE: a claude run from inside Claude Code would take itself for a nested session.
    unset: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'],
    contextWindow: 200_000,
  },
  {
    id: 'codex',
    name: 'Codex',
    brand: 'Codex',
    login: 'your ChatGPT login',
    loginCommand: ['codex', 'login'],
    statusCommand: ['codex', 'login', 'status'],
    unset: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    contextWindow: 200_000,
  },
]

export function cliById(id: string): Cli | undefined {
  return CLIS.find((c) => c.id === id)
}

/** The command's path on PATH, or null. */
export function which(command: string, env: Record<string, string | undefined> = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const path = join(dir, command)
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {}
  }
  return null
}

function envFor(cli: Cli, env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !cli.unset.includes(k)) out[k] = v
  // Its caller summarises the conversation, not the command.
  if (cli.id === 'claude') out.DISABLE_AUTO_COMPACT = '1'
  return out
}

const loginHint = (cli: Cli) => `run \`${cli.loginCommand.join(' ')}\``

/** Whether the command is installed, and logged in (SET-36, SET-38). */
export async function cliStatus(
  id: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ installed: boolean; loggedIn: boolean }> {
  const cli = cliById(id)
  const path = cli && which(cli.id, env)
  if (!cli || !path) return { installed: false, loggedIn: false }
  const loggedIn = await new Promise<boolean>((resolve) => {
    const child = spawn(path, cli.statusCommand.slice(1), { env: envFor(cli, env), stdio: 'ignore', timeout: 10_000 })
    child.on('error', () => resolve(false))
    child.on('exit', (code) => resolve(code === 0))
  })
  return { installed: true, loggedIn }
}

/** A `claude` or `codex` link, or why not (MOD-21): never reached but by its own id (MOD-61). */
export async function cliAttempt(id: string, modelId?: string): Promise<Resolved | Failed> {
  const cli = cliById(id)!
  const { installed, loggedIn } = await cliStatus(id)
  if (!installed) return { failed: `${cli.name} is not installed (no \`${cli.id}\` on PATH)` }
  if (!loggedIn) return { failed: `${cli.name} is not logged in; ${loginHint(cli)}` }
  const model = modelId && modelId !== 'default' ? modelId : 'default'
  return {
    rung: 'cli',
    backend: cli.id,
    baseURL: '',
    modelId: model,
    local: false,
    contextWindow: cli.contextWindow,
    reason: `through ${cli.login}`,
    rejected: [],
    server: { backend: cli.id, baseURL: '', cli: cli.id },
  }
}

// ---- The prompt ----

type Prompt = LanguageModelV2CallOptions['prompt']

export interface Image {
  mediaType: string
  /** Base64. */
  data: string
}

/** What one run is given: a system prompt, and one user message of text and pictures. */
export interface Asked {
  system: string
  parts: ({ type: 'text'; text: string } | ({ type: 'image' } & Image))[]
  warnings: LanguageModelV2CallWarning[]
}

function base64(data: URL | Uint8Array | string): string | null {
  if (data instanceof URL) return null
  if (typeof data === 'string') {
    const m = /^data:[^;]*;base64,(.*)$/.exec(data)
    return m ? m[1] : /^https?:/.test(data) ? null : data
  }
  return Buffer.from(data).toString('base64')
}

function outputText(output: any): string {
  if (output == null) return ''
  if (output.type === 'text' || output.type === 'error-text') return String(output.value)
  if (output.type === 'content') return output.value.map((v: any) => (v.type === 'text' ? v.text : `[${v.mediaType} attached]`)).join('\n')
  return JSON.stringify(output.value ?? output)
}

/**
 * How a command's model is asked to write a call (MOD-65). Claude writes its
 * own form whatever it is asked for, and asked for another it goes on writing
 * calls until it is cut off.
 */
const FORMS: Record<Cli['id'], { how: string; calls: (calls: { id: string; name: string; args: unknown }[]) => string }> = {
  claude: {
    how: [
      'To call one or more, end your reply with one block like this, and write nothing after it:',
      '<function_calls>',
      '<invoke name="<tool name>">',
      '<parameter name="<argument>"><its value; JSON when it is not a string></parameter>',
      '</invoke>',
      '</function_calls>',
    ].join('\n'),
    // In one block, as it is asked to: what is after a block's end is not read.
    calls: (calls) => {
      const given = (args: unknown) => Object.entries(args && typeof args === 'object' ? args : { input: args ?? '' })
      const invokes = calls.map(({ name, args }) => `<invoke name="${name}">\n${given(args).map(([k, v]) => `<parameter name="${k}">${typeof v === 'string' ? v : JSON.stringify(v)}</parameter>\n`).join('')}</invoke>\n`)
      return `\n<function_calls>\n${invokes.join('')}</function_calls>`
    },
  },
  codex: {
    how: [
      'To call one, end your reply with a block like this, one block per call, and write nothing after the last:',
      '<tool_call>',
      '{"name": "<tool name>", "arguments": {<the arguments, as JSON>}}',
      '</tool_call>',
    ].join('\n'),
    calls: (calls) => calls.map(({ id, name, args }) => `\n<tool_call>\n{"id": ${JSON.stringify(id)}, "name": ${JSON.stringify(name)}, "arguments": ${JSON.stringify(args ?? {})}}\n</tool_call>`).join(''),
  },
}

/** navi's tools, and how to call them (MOD-62). */
export function toolPrompt(o: Pick<LanguageModelV2CallOptions, 'tools' | 'toolChoice'>, cli: Cli['id']): string {
  const tools = (o.tools ?? []).filter((t) => t.type === 'function')
  if (!tools.length || o.toolChoice?.type === 'none') return ''
  const must =
    o.toolChoice?.type === 'required'
      ? '\nThis reply must call at least one tool.'
      : o.toolChoice?.type === 'tool'
        ? `\nThis reply must call ${o.toolChoice.toolName}.`
        : ''
  const list = tools.map((t) => JSON.stringify({ name: t.name, ...(t.description && { description: t.description }), parameters: t.inputSchema }))
  return [
    '# Tools',
    '',
    'You cannot run anything yourself: you have no tools of your own. The tools below are the only ones, and navi runs them for you.',
    FORMS[cli].how,
    'navi runs them and sends each result back as <tool_result>, in the same order. When no tool is needed, answer in plain text, without these tags.' + must,
    '',
    'The tools, with their arguments as JSON Schema:',
    ...list,
  ].join('\n')
}

/**
 * The whole conversation as one system prompt and one message (MOD-62): a
 * command takes a single prompt, so earlier turns are written out in tags,
 * tool calls and results included. Thinking is not sent back (MOD-52). With
 * `from`, only the messages from there on, for a run that holds the rest (MOD-66).
 */
export function toAsked(o: Pick<LanguageModelV2CallOptions, 'prompt' | 'tools' | 'toolChoice' | 'responseFormat'>, cli: Cli['id'], from = 0): Asked {
  const warnings: LanguageModelV2CallWarning[] = []
  const system = o.prompt.filter((m) => m.role === 'system').map((m) => m.content as string)
  const tools = toolPrompt(o, cli)
  if (tools) system.push(tools)
  if (o.responseFormat?.type === 'json')
    system.push(`Answer with JSON only, no prose and no code fence${o.responseFormat.schema ? `, matching this JSON Schema: ${JSON.stringify(o.responseFormat.schema)}` : ''}.`)
  const rest = o.prompt.filter((m) => m.role !== 'system')
  const parts: Asked['parts'] = []
  const text = (t: string) => {
    const last = parts.at(-1)
    if (last?.type === 'text') last.text += t
    else parts.push({ type: 'text', text: t })
  }
  const image = (data: URL | Uint8Array | string, mediaType: string) => {
    const b = base64(data)
    if (b && mediaType.startsWith('image/')) parts.push({ type: 'image', mediaType, data: b })
    else warnings.push({ type: 'other', message: `dropped a ${mediaType} file` })
  }
  const userContent = (m: Extract<Prompt[number], { role: 'user' }>) => {
    for (const p of m.content) {
      if (p.type === 'text') text(p.text)
      else if (p.type === 'file') image(p.data, p.mediaType)
    }
  }
  // A first question alone needs no transcript around it.
  if (rest.length === 1 && rest[0].role === 'user') {
    userContent(rest[0])
    return { system: system.join('\n\n'), parts, warnings }
  }
  const tagged = !from || rest.length > from + 1
  if (!from) text('The conversation so far, oldest first. Your own earlier replies are in <assistant>. Write the assistant\'s next reply.\n')
  // Results come as they finish, and Claude's calls carry no id to tell them by.
  const before = rest[from - 1]
  let order = before?.role === 'assistant' ? before.content.flatMap((p) => (p.type === 'tool-call' ? [p.toolCallId] : [])) : []
  for (const m of rest.slice(from)) {
    if (m.role === 'user') {
      if (tagged) text('\n<user>\n')
      userContent(m)
      if (tagged) text('\n</user>\n')
    } else if (m.role === 'assistant') {
      text('\n<assistant>\n')
      for (const p of m.content) if (p.type === 'text') text(p.text)
      const made = m.content.flatMap((p) => (p.type === 'tool-call' ? [{ id: p.toolCallId, name: p.toolName, args: typeof p.input === 'string' ? (parsed(p.input) ?? p.input) : p.input }] : []))
      if (made.length) text(FORMS[cli].calls(made))
      order = made.map((c) => c.id)
      text('\n</assistant>\n')
    } else if (m.role === 'tool') {
      for (const p of m.content.toSorted((a, b) => order.indexOf(a.toolCallId) - order.indexOf(b.toolCallId))) {
        text(`\n<tool_result id=${JSON.stringify(p.toolCallId)} name=${JSON.stringify(p.toolName)}>\n${outputText(p.output)}\n`)
        const out = p.output as any
        if (out?.type === 'content') for (const v of out.value) if (v.type === 'media') image(v.data, v.mediaType)
        text('</tool_result>\n')
      }
    }
  }
  return { system: system.join('\n\n'), parts, warnings }
}

// ---- Tool calls in the answer ----

const OPENS = ['<tool_call>', '<function_calls>', '<invoke name="']
const CALL = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)|<invoke name="([^"]+)"[^>]*>/g
const PARAMETER = /\s*<parameter name="([^"]+)"[^>]*>/y
const CLOSE = /\s*<\/invoke>/y
/** Where a value may end: before the next one, or the call's own end. */
const VALUE_END = /<\/parameter>(?=\s*(?:<parameter name="|<\/invoke>))/g
const ENDED = '</function_calls>'

type Tools = LanguageModelV2CallOptions['tools']

function parsed(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

/** The JSON types a schema allows; none when it does not say. */
function kindsOf(schema: any, root: any, depth = 0): string[] {
  if (!schema || typeof schema !== 'object' || depth > 8) return []
  const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)
  const at = typeof schema.$ref === 'string' && schema.$ref.startsWith('#/') ? schema.$ref.slice(2).split('/').reduce((s: any, k: string) => s?.[k], root) : undefined
  return [
    ...[schema.type ?? []].flat(),
    ...(schema.enum ?? []).map(kind),
    ...('const' in schema ? [kind(schema.const)] : []),
    ...[at, ...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])].flatMap((s) => kindsOf(s, root, depth + 1)),
  ]
}

/** A value as its tool's schema has it: where text is allowed it stays text, unless only another type reads so. */
function valueFor(schema: any, key: string, raw: string): unknown {
  const kinds = kindsOf(schema?.properties?.[key], schema)
  const value = parsed(raw)
  if (value === undefined) return raw
  if (!kinds.includes('string')) return value
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  return ['null', 'array', 'object'].includes(kind) && kinds.includes(kind) ? value : raw
}

export interface Call {
  toolCallId: string
  toolName: string
  input: string
}

const newId = () => `call_${randomUUID().slice(0, 8)}`

function callFrom(raw: string): Call | null {
  const body = raw.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  let j: any
  try {
    j = JSON.parse(body)
  } catch {
    return null
  }
  const name = j?.name ?? j?.tool
  if (typeof name !== 'string' || !name) return null
  const args = j.arguments ?? j.parameters ?? j.input ?? {}
  return {
    toolCallId: newId(),
    toolName: name,
    // Raw JSON text: the SDK checks it against the tool's schema.
    input: typeof args === 'string' ? args : JSON.stringify(args),
  }
}

/**
 * An answer's text and the tool calls written into it, in either form
 * (MOD-65); a block that is not a call stays text. Words after the first call
 * are dropped, and so are calls after the block's end: they were written
 * without the results, or with made-up ones. `dropped` says there were any,
 * a call left out between two others included.
 */
export function parseCalls(answer: string, tools?: Tools): { text: string; calls: Call[]; dropped: boolean } {
  const calls: Call[] = []
  let end = 0
  let dropped = false
  const between = (to?: number) => !/^(\s|<\/?function_calls>|<\/?tool_call>)*$/.test(answer.slice(end, to))
  const seen = new Set<string>()
  let text = answer
  CALL.lastIndex = 0
  for (let m = CALL.exec(answer); m; m = CALL.exec(answer)) {
    const [whole, json, name] = m
    let call: Call | null
    if (name === undefined) {
      call = callFrom(json)
      if (!call && json.startsWith('<')) CALL.lastIndex = m.index + '<tool_call>'.length
    } else {
      if (!tools?.length || quoted(answer, m.index)) continue
      const read = invoked(answer, m.index + whole.length, name, tools)
      // Past one that cannot be read, what looks like a call may be its content.
      if (!read) break
      CALL.lastIndex = read.end
      call = tools.some((t) => t.name === name) ? read.call : null
    }
    if (!call) continue
    if (!calls.length) text = answer.slice(0, m.index).replace(/<(function_calls|tool_call)>\s*$/, '').trimEnd()
    // Claude goes on writing the same call, or writes it again in the other form.
    const key = `${call.toolName} ${call.input}`
    if (!seen.has(key) || (name === undefined && !seen.has(`<invoke> ${key}`))) {
      if (calls.length) dropped ||= between(m.index)
      calls.push(call)
      end = CALL.lastIndex
    }
    seen.add(key)
    if (name !== undefined) seen.add(`<invoke> ${key}`)
    const rest = answer.slice(CALL.lastIndex).trimStart()
    if (rest.startsWith(ENDED) && !/^\s*<(function_calls>|invoke name=")/.test(rest.slice(ENDED.length))) break
  }
  if (calls.length) dropped ||= between()
  return { text, calls, dropped }
}

/** Whether what is at `at` is in a code block or span: an example, not a call. */
function quoted(answer: string, at: number): boolean {
  const before = answer.slice(0, at)
  return (before.match(/^ {0,3}(```|~~~)/gm)?.length ?? 0) % 2 === 1 || before.endsWith('`')
}

/** The call whose `<invoke>` tag ends at `at`, and where it ends; null when it cannot be told. */
function invoked(answer: string, at: number, toolName: string, tools: NonNullable<Tools>): { call: Call; end: number } | null {
  const tool = tools.find((t) => t.name === toolName)
  const schema = tool?.type === 'function' ? tool.inputSchema : undefined
  const args: Record<string, unknown> = {}
  let sure = true
  for (;;) {
    PARAMETER.lastIndex = at
    const p = PARAMETER.exec(answer)
    if (!p) break
    const from = PARAMETER.lastIndex
    const ends = [...answer.slice(from).matchAll(VALUE_END)].map((e) => answer.slice(from, from + e.index))
    if (!ends.length) return null
    // A value may hold calls itself, such as a file about them: it ends where those in it are closed.
    const value = ends.find((v) => v.split('<parameter name="').length === v.split('</parameter>').length)
    sure &&= value !== undefined
    args[p[1]] = valueFor(schema, p[1], value ?? ends[0])
    at = from + (value ?? ends[0]).length + '</parameter>'.length
  }
  CLOSE.lastIndex = at
  if (!CLOSE.test(answer)) return null
  const end = CLOSE.lastIndex
  if (!sure && !/^\s*($|<\/function_calls>|<invoke name=")/.test(answer.slice(end))) return null
  return { call: { toolCallId: newId(), toolName, input: JSON.stringify(args) }, end }
}

/**
 * Streams text on, holding only trailing whitespace and what could still be
 * the start of a call; from one on, the rest is held for parseCalls
 * at the end.
 */
export class Holder {
  private all = ''
  private sent = 0
  private held = false
  private tools: Tools

  constructor(tools?: Tools) {
    this.tools = tools
  }

  push(delta: string): string {
    this.all += delta
    if (this.held) return ''
    const opens = this.tools?.length ? OPENS : OPENS.slice(0, 1)
    const at = Math.min(...opens.map((o) => this.all.indexOf(o, this.sent)).map((i) => (i < 0 ? Infinity : i)))
    if (at < Infinity) this.held = true
    let to = at
    if (at === Infinity) {
      const keep = opens.map((o) => {
        for (let n = Math.min(o.length - 1, this.all.length); n > 0; n--) if (o.startsWith(this.all.slice(-n))) return n
        return 0
      })
      to = this.all.length - Math.max(...keep)
    }
    // Whitespace too: before a call it is dropped, not sent.
    while (to > this.sent && /\s/.test(this.all[to - 1])) to--
    return this.flush(to)
  }

  /** What is left to say, and the calls. */
  end(): ReturnType<typeof parseCalls> {
    return parseCalls(this.all.slice(this.sent), this.tools)
  }

  private flush(to: number): string {
    const out = this.all.slice(this.sent, to)
    this.sent = Math.max(this.sent, to)
    return out
  }
}

// ---- Running a command ----

/** `think: false` asks for the least effort the command has a flag for (MOD-63). */
export function cliArgs(cli: Cli, o: { model?: string; system: string; think?: boolean; dir: string; images?: string[]; instructions?: string }): string[] {
  const model = o.model && o.model !== 'default' ? o.model : undefined
  if (cli.id === 'claude')
    return [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      // No built-in tools, no MCP servers, no skills, nothing it could ask to run.
      '--tools', '',
      '--strict-mcp-config',
      '--safe-mode',
      '--disable-slash-commands',
      '--permission-mode', 'dontAsk',
      '--no-session-persistence',
      '--system-prompt', o.system,
      ...(model ? ['--model', model] : []),
      ...(o.think === false ? ['--effort', 'low'] : []),
    ]
  return [
    'exec',
    '--json',
    '--sandbox', 'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '-C', o.dir,
    '-c', 'approval_policy=never',
    '-c', 'web_search=disabled',
    '-c', `model_instructions_file=${o.instructions}`,
    '-c', 'project_doc_max_bytes=0',
    ...['environment_context', 'permissions_instructions', 'apps_instructions', 'collaboration_mode_instructions', 'skills_usage_instructions', 'plugin_usage_instructions', 'apps_usage_instructions'].flatMap((k) => ['-c', `include_${k}=false`]),
    ...CODEX_OFF.flatMap((f) => ['--disable', f]),
    ...(model ? ['--model', model] : []),
    ...(o.think === false ? ['-c', 'model_reasoning_effort=low'] : []),
    ...(o.images ?? []).flatMap((p) => ['-i', p]),
    '-',
  ]
}

/** Codex's own tools, as feature flags (codex 0.154). */
export const CODEX_OFF = [
  'shell_tool',
  'unified_exec',
  'view_image',
  'multi_agent',
  'apps',
  'plugins',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'image_generation',
  'skill_search',
  'tool_suggest',
  'goals',
  'sleep_tool',
  'in_app_browser',
  'memories',
]

const LIMIT = /usage limit|rate[ _-]?limit|limit reached|hit your( usage)? limit|too many requests|overloaded|out of extra usage/i
const NO_LOGIN = /not logged in|please run \/login|unauthori[sz]ed|authentication|invalid api key|oauth token/i

const UNSERVED = /model[^.]{0,60}(not supported|not available|does not exist|not found)|unknown model|invalid model/i

function short(words: string): string {
  const s = words.replace(/\s+/g, ' ').trim()
  return s.length > 80 ? `${s.slice(0, 79)}…` : s
}

/** What a failed run was, as a call's trouble (MOD-64). */
export function cliTrouble(cli: Cli, words: string, { status, code }: { status?: number; code?: string } = {}): CallError {
  const said = short(words) || 'it ended without an answer'
  const as = (t: Trouble, detail = said) => new CallError(`neorouter: ${cli.id}: ${words || said}`, t, detail, status)
  const seen = status ?? Number(/\b([45]\d\d)\b/.exec(words)?.[1] ?? NaN)
  const st = Number.isNaN(seen) ? undefined : seen
  if (code === 'authentication_failed' || st === 401 || st === 403 || (!st && NO_LOGIN.test(words)))
    return as('key', `not logged in; ${loginHint(cli)} (${said})`)
  if (code === 'rate_limit' || LIMIT.test(words)) return as('busy')
  if (code === 'billing_error') return as('credit')
  if (UNSERVED.test(words)) return as('gone')
  if (code === 'invalid_request') return as('request')
  if (code === 'server_error') return as('server')
  // No status: a 5xx's kinds, so the words can still say gone or loading.
  return as(troubleOf(st ?? 500, words))
}

/** Lines of a child's stdout, as they come. */
async function* lines(stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  let buffer = ''
  for await (const chunk of stream) {
    buffer += chunk.toString()
    const all = buffer.split('\n')
    buffer = all.pop() ?? ''
    for (const l of all) if (l.trim()) yield l
  }
  if (buffer.trim()) yield buffer
}

const EMPTY_USAGE: LanguageModelV2Usage = { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined }

/** Claude Code's usage: cache reads and writes are part of the prompt, as navi counts them. */
function claudeUsage(u: any): LanguageModelV2Usage {
  if (!u) return EMPTY_USAGE
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  const thought = u.output_tokens_details?.thinking_tokens
  return {
    inputTokens: input,
    outputTokens: u.output_tokens,
    totalTokens: input + (u.output_tokens ?? 0),
    ...(typeof u.cache_read_input_tokens === 'number' && { cachedInputTokens: u.cache_read_input_tokens }),
    ...(typeof thought === 'number' && thought > 0 && { reasoningTokens: thought }),
  }
}

function codexUsage(u: any): LanguageModelV2Usage {
  if (!u) return EMPTY_USAGE
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    totalTokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
    ...(typeof u.cached_input_tokens === 'number' && { cachedInputTokens: u.cached_input_tokens }),
    ...(typeof u.reasoning_output_tokens === 'number' && { reasoningTokens: u.reasoning_output_tokens }),
  }
}

/** Past this share of the window a run is not kept (MOD-66): it also holds its thinking, which its caller does not count. */
const FULL = 0.75

async function start(cli: Cli, o: LanguageModelV2CallOptions, asked: Asked, modelId: string, think: boolean | undefined): Promise<Run> {
  const path = which(cli.id)
  if (!path) throw new CallError(`neorouter: no ${cli.id} on PATH`, 'key', `${cli.name} is not installed`)
  // An empty directory to run in: nothing of the user's for it to read.
  const dir = await mkdtemp(join(tmpdir(), `neorouter-${cli.id}-`))
  const images: string[] = []
  if (cli.id === 'codex')
    for (const [i, p] of asked.parts.entries())
      if (p.type === 'image') {
        const file = join(dir, `image-${i}.${p.mediaType.split('/')[1] ?? 'png'}`)
        await writeFile(file, Buffer.from(p.data, 'base64'))
        images.push(file)
      }
  const instructions = join(dir, 'instructions.md')
  if (cli.id === 'codex') await writeFile(instructions, asked.system || 'You are a helpful assistant.')
  const args = cliArgs(cli, { model: modelId, system: asked.system, think, dir, images, instructions })
  if (process.env.NEOROUTER_DEBUG) console.error(cli.id, JSON.stringify(args.filter((a) => a !== asked.system)))
  const child = spawn(path, args, { cwd: dir, env: envFor(cli, process.env), stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr!.on('data', (c) => (stderr = (stderr + c.toString()).slice(-4000)))
  let spawnError: Error | undefined
  child.on('error', (e) => (spawnError = e))
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  child.stdin!.on('error', () => {})
  return { child, dir, lines: lines(child.stdout!), exited, stderr: () => stderr, spawnError: () => spawnError }
}

/** One step of the command, as stream parts after stream-start; throws a CallError on failure. */
export function runCli(cli: Cli, o: LanguageModelV2CallOptions, r: Pick<Resolved, 'modelId'>, think: boolean | undefined, metadata: unknown): { parts: AsyncGenerator<LanguageModelV2StreamPart> } {
  const messages = o.prompt.filter((m) => m.role !== 'system')
  const whole = toAsked(o, cli.id)
  // Only a conversation with tools goes on; a lone question ends with its answer.
  const keeps = cli.id === 'claude' && !!o.tools?.length
  const key = JSON.stringify([r.modelId, think, whole.system])

  async function* parts(): AsyncGenerator<LanguageModelV2StreamPart> {
    const open = keeps ? take(key, messages) : null
    const more = open && toAsked(o, cli.id, open.from)
    if (open && !more?.parts.length) close(open.run)
    else if (open && more) {
      const state = { answered: false, yielded: false }
      try {
        yield* step(open.run, more, state)
        return
      } catch (e) {
        // It died while it was kept, or its own thinking filled its window: asked
        // afresh, as if it had not been, unless that would only fail again.
        const hopeless = e instanceof CallError && ['key', 'busy', 'credit'].includes(e.trouble)
        if (hopeless || state.yielded || o.abortSignal?.aborted) throw e
      }
    }
    yield* step(await start(cli, o, whole, r.modelId, think), whole)
  }

  async function* step(run: Run, asked: Asked, state = { answered: false, yielded: false }): AsyncGenerator<LanguageModelV2StreamPart> {
    const { child } = run
    let keeping = false
    const stop = () => child.kill('SIGTERM')
    if (o.abortSignal?.aborted) stop()
    o.abortSignal?.addEventListener('abort', stop, { once: true })
    if (cli.id === 'claude') {
      const content = asked.parts.map((p) =>
        p.type === 'text' ? p : { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } },
      )
      child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
    } else child.stdin!.write(asked.parts.map((p) => (p.type === 'text' ? p.text : '')).join(''))
    if (!keeps) child.stdin!.end()

    const hold = new Holder(o.toolChoice?.type === 'none' ? undefined : o.tools)
    const text = 'txt-0'
    const reasoningId = 'reasoning-0'
    let texting = false
    let thinking = false
    let streamed = false
    let usage = EMPTY_USAGE
    let finish: LanguageModelV2FinishReason = 'stop'
    let failure: CallError | undefined
    let lastError = ''
    let spoken = ''
    const say = function* (delta: string): Generator<LanguageModelV2StreamPart> {
      const out = hold.push(delta)
      if (!out) return
      if (thinking) {
        yield { type: 'reasoning-end', id: reasoningId }
        thinking = false
      }
      state.yielded = true
      if (!texting) yield { type: 'text-start', id: text }
      texting = true
      spoken += out
      yield { type: 'text-delta', id: text, delta: out }
    }
    const thought = function* (delta: string): Generator<LanguageModelV2StreamPart> {
      if (!delta) return
      state.yielded = true
      if (!thinking) yield { type: 'reasoning-start', id: reasoningId }
      thinking = true
      yield { type: 'reasoning-delta', id: reasoningId, delta }
    }
    try {
      // By hand: leaving a for-await would close the output of a run that is kept.
      for (let l = await run.lines.next(); !l.done; l = await run.lines.next()) {
        const line = l.value
        let e: any
        try {
          e = JSON.parse(line)
        } catch {
          continue
        }
        if (cli.id === 'claude') {
          if (e.type === 'stream_event') {
            const d = e.event?.delta
            if (e.event?.type === 'content_block_delta' && d?.type === 'text_delta') {
              streamed = true
              yield* say(d.text ?? '')
            } else if (e.event?.type === 'content_block_delta' && d?.type === 'thinking_delta') {
              streamed = true
              yield* thought(d.thinking ?? '')
            } else if (e.event?.type === 'message_delta' && d?.stop_reason === 'max_tokens') finish = 'length'
          } else if (e.type === 'assistant') {
            if (e.error) failure ??= cliTrouble(cli, (e.message?.content ?? []).map((c: any) => c.text ?? '').join(' '), { code: e.error })
            else if (!streamed)
              for (const c of e.message?.content ?? []) {
                if (c.type === 'thinking') yield* thought(c.thinking ?? '')
                if (c.type === 'text') yield* say(c.text ?? '')
              }
          } else if (e.type === 'result') {
            usage = claudeUsage(e.usage)
            if (e.is_error)
              failure ??= cliTrouble(cli, String(e.result ?? e.subtype ?? ''), { status: e.api_error_status ?? undefined })
            if (e.stop_reason === 'max_tokens') finish = 'length'
            state.answered = true
            if (keeps) break
          }
        } else {
          if (e.type === 'item.completed' && e.item?.type === 'agent_message') {
            yield* say((streamed ? '\n\n' : '') + (e.item.text ?? ''))
            streamed = true
          } else if (e.type === 'item.completed' && e.item?.type === 'reasoning') yield* thought(e.item.text ?? '')
          else if (e.type === 'turn.completed') usage = codexUsage(e.usage)
          else if (e.type === 'turn.failed') failure ??= cliTrouble(cli, String(e.error?.message ?? ''))
          else if (e.type === 'error') lastError = String(e.message ?? '')
        }
      }
      const code = keeps && state.answered ? 0 : await run.exited
      const spawnError = run.spawnError()
      if (spawnError) throw new CallError(`neorouter: ${cli.id}: ${spawnError.message}`, 'key', `${cli.name} could not be started`)
      if (o.abortSignal?.aborted) throw o.abortSignal.reason
      if (failure) throw failure
      if (code !== 0 || (keeps && !state.answered)) throw cliTrouble(cli, lastError || run.stderr().trim().split('\n').at(-1) || `${cli.id} exited ${code}`)
      const { text: tail, calls, dropped } = hold.end()
      if (tail) {
        if (thinking) {
          yield { type: 'reasoning-end', id: reasoningId }
          thinking = false
        }
        if (!texting) yield { type: 'text-start', id: text }
        texting = true
        yield { type: 'text-delta', id: text, delta: tail }
      }
      if (thinking) yield { type: 'reasoning-end', id: reasoningId }
      if (texting) yield { type: 'text-end', id: text }
      for (const c of calls) yield { type: 'tool-call', ...c }
      // Not one whose words were not all passed on: it would go on from what its caller never saw.
      if (keeps && !dropped && finish === 'stop' && (usage.totalTokens ?? 0) < FULL * cli.contextWindow) {
        keeping = true
        keep(run, key, messages, { text: spoken + tail, calls: calls.map((c) => c.toolCallId) })
      }
      if (calls.length) finish = 'tool-calls'
      yield { type: 'finish', finishReason: finish, usage, providerMetadata: metadata as any }
    } finally {
      o.abortSignal?.removeEventListener('abort', stop)
      if (!keeping) close(run)
    }
  }
  return { parts: parts() }
}

function unsupported(o: LanguageModelV2CallOptions): LanguageModelV2CallWarning[] {
  const w: LanguageModelV2CallWarning[] = []
  // MOD-63: the commands take no cap, temperature or stop sequence.
  if (o.maxOutputTokens != null) w.push({ type: 'unsupported-setting', setting: 'maxOutputTokens' })
  if (o.temperature != null) w.push({ type: 'unsupported-setting', setting: 'temperature' })
  if (o.topP != null) w.push({ type: 'unsupported-setting', setting: 'topP' })
  if (o.stopSequences?.length) w.push({ type: 'unsupported-setting', setting: 'stopSequences' })
  return w
}

/**
 * A stream that starts only once the command has said something, so a run
 * that fails before its answer begins rejects here, and a chain can move on
 * (MOD-40), as an HTTP status would.
 */
export async function cliStream(cli: Cli, o: LanguageModelV2CallOptions, r: Resolved, think: boolean | undefined, metadata: unknown) {
  const { parts } = runCli(cli, o, r, think, metadata)
  const first = await parts.next()
  const warnings = [...unsupported(o), ...toAsked(o, cli.id).warnings]
  const stream = new ReadableStream<LanguageModelV2StreamPart>({
    async start(controller) {
      controller.enqueue({ type: 'stream-start', warnings })
      controller.enqueue({ type: 'response-metadata', modelId: r.modelId })
      try {
        if (!first.done) controller.enqueue(first.value)
        for await (const p of parts) controller.enqueue(p)
        controller.close()
      } catch (e) {
        controller.error(e)
      }
    },
    cancel() {
      void parts.return(undefined)
    },
  })
  return { stream }
}

/** The same run, collected. */
export async function cliGenerate(cli: Cli, o: LanguageModelV2CallOptions, r: Resolved, think: boolean | undefined, metadata: unknown) {
  const content: LanguageModelV2Content[] = []
  let finishReason: LanguageModelV2FinishReason = 'unknown'
  let usage = EMPTY_USAGE
  let text = ''
  let thought = ''
  for await (const p of runCli(cli, o, r, think, metadata).parts) {
    if (p.type === 'text-delta') text += p.delta
    else if (p.type === 'reasoning-delta') thought += p.delta
    else if (p.type === 'tool-call') content.push(p)
    else if (p.type === 'finish') {
      finishReason = p.finishReason
      usage = p.usage
    }
  }
  return {
    content: [
      ...(thought ? [{ type: 'reasoning' as const, text: thought }] : []),
      ...(text.trim() ? [{ type: 'text' as const, text: content.length ? text.trimEnd() : text }] : []),
      ...content,
    ],
    finishReason,
    usage,
    providerMetadata: metadata as any,
    response: { modelId: r.modelId },
    warnings: [...unsupported(o), ...toAsked(o, cli.id).warnings],
  }
}
