import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { generateText, jsonSchema, streamText, tool } from 'ai'
import { CallError } from '../src/provider.ts'
import { Holder, parseCalls, toAsked } from '../src/clis.ts'

/**
 * Stub `claude` and `codex` commands: each records its argv, stdin, cwd and
 * environment, then prints what the test put in its out file. `auth status`
 * and `login status` exit as the test says. A `.later` file is what a kept one
 * prints from its second question on.
 */
const STUB = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = process.env.STUB_DIR, name = path.basename(process.argv[1]), args = process.argv.slice(2)
const status = (name === 'claude' && args[0] === 'auth') || (name === 'codex' && args[0] === 'login')
if (status) process.exit(fs.existsSync(path.join(dir, name + '.out-of-login')) ? 1 : 0)
let asked = 0
const say = (input) => {
  const at = args.findIndex((a) => a.startsWith('model_instructions_file='))
  const instructions = at >= 0 ? fs.readFileSync(args[at].split('=').slice(1).join('='), 'utf8') : null
  fs.writeFileSync(path.join(dir, name + '.call.json'), JSON.stringify({ args, input, cwd: process.cwd(), instructions, key: process.env.ANTHROPIC_API_KEY ?? null, pid: process.pid }))
  const later = path.join(dir, name + '.later')
  fs.writeSync(1, fs.readFileSync(asked++ && fs.existsSync(later) ? later : path.join(dir, name + '.out'), 'utf8'))
  const code = Number(fs.readFileSync(path.join(dir, name + '.exit'), 'utf8'))
  if (code) process.exit(code)
}
if (name === 'claude') require('readline').createInterface({ input: process.stdin }).on('line', say).on('close', () => process.exit(0))
else say(fs.readFileSync(0, 'utf8'))
`

const realEnv = { HOME: process.env.HOME, PATH: process.env.PATH, QUIET: process.env.NEOROUTER_QUIET, KEY: process.env.ANTHROPIC_API_KEY }
let dir: string

async function stub(name: 'claude' | 'codex', events: unknown[], exit = 0) {
  await writeFile(join(dir, `${name}.out`), events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  await writeFile(join(dir, `${name}.exit`), String(exit))
}

const called = async (name: string) => JSON.parse(await readFile(join(dir, `${name}.call.json`), 'utf8'))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'neorouter-clis-'))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  for (const name of ['claude', 'codex']) {
    await writeFile(join(bin, name), STUB)
    await chmod(join(bin, name), 0o755)
  }
  await mkdir(join(dir, '.navi'))
  process.env.HOME = dir
  process.env.PATH = `${bin}:${dirname(process.execPath)}`
  process.env.STUB_DIR = dir
  process.env.NEOROUTER_QUIET = '1'
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-reach-claude'
  const { reset } = await import('../src/index.ts')
  reset()
})

after(() => {
  process.env.HOME = realEnv.HOME
  process.env.PATH = realEnv.PATH
  if (realEnv.QUIET === undefined) delete process.env.NEOROUTER_QUIET
  if (realEnv.KEY === undefined) delete process.env.ANTHROPIC_API_KEY
  else process.env.ANTHROPIC_API_KEY = realEnv.KEY
})

const listDir = tool({
  description: 'List entries in a directory',
  inputSchema: jsonSchema<{ path: string }>({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
})

const claudeText = (text: string) => [
  { type: 'system', subtype: 'init', model: 'claude-haiku-5-5', tools: [] },
  ...text.match(/[\s\S]{1,7}/g)!.map((t) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } })),
  { type: 'assistant', message: { content: [{ type: 'text', text }] } },
  { type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 2, cache_creation_input_tokens: 895, cache_read_input_tokens: 100, output_tokens: 47, output_tokens_details: { thinking_tokens: 0 } } },
]

// MOD-62: the command's own tools off; navi's in the system prompt; MOD-60: the login, not a key
test('claude is run with its tools off, navi\'s tools in the prompt, and no API key', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('claude', claudeText('Hello.'))
  const { text } = await generateText({ model: auto({ provider: 'claude' }), system: 'You are navi.', prompt: 'hi', tools: { list_dir: listDir } })
  assert.equal(text, 'Hello.')
  const c = await called('claude')
  const flag = (f: string) => c.args[c.args.indexOf(f) + 1]
  assert.ok(c.args.includes('-p'))
  assert.equal(flag('--tools'), '')
  assert.equal(flag('--permission-mode'), 'dontAsk')
  assert.equal(flag('--output-format'), 'stream-json')
  assert.equal(flag('--input-format'), 'stream-json')
  for (const f of ['--strict-mcp-config', '--safe-mode', '--disable-slash-commands', '--no-session-persistence']) assert.ok(c.args.includes(f), f)
  assert.ok(!c.args.includes('--model'), 'the bare id lets the command pick')
  assert.match(flag('--system-prompt'), /^You are navi\./)
  assert.match(flag('--system-prompt'), /<invoke name="<tool name>">/)
  assert.doesNotMatch(flag('--system-prompt'), /<tool_call>/)
  assert.match(flag('--system-prompt'), /"name":"list_dir"/)
  assert.deepEqual(JSON.parse(c.input), { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } })
  assert.equal(c.key, null)
  assert.notEqual(c.cwd, process.cwd())
})

// MOD-60: claude:<model> pins it; MOD-63: think false asks for low effort
test('claude:<model> passes the model, and thinking off asks for low effort', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('claude', claudeText('ok'))
  await generateText({ model: auto({ provider: 'claude', model: 'sonnet', think: false }), prompt: 'hi' })
  const c = await called('claude')
  assert.equal(c.args[c.args.indexOf('--model') + 1], 'sonnet')
  assert.equal(c.args[c.args.indexOf('--effort') + 1], 'low')
})

// MOD-62: read-only sandbox, codex's tools off, navi's system prompt as its instructions
test('codex is run read-only with its tools off and navi\'s instructions', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('codex', [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Hello.' } },
    { type: 'turn.completed', usage: { input_tokens: 3765, cached_input_tokens: 1000, output_tokens: 257, reasoning_output_tokens: 227 } },
  ])
  const r = await generateText({ model: auto({ provider: 'codex', model: 'gpt-6-luna' }), system: 'You are navi.', prompt: 'hi', tools: { list_dir: listDir } })
  assert.equal(r.text, 'Hello.')
  assert.equal(r.usage.inputTokens, 3765)
  assert.equal(r.usage.cachedInputTokens, 1000)
  assert.equal(r.usage.reasoningTokens, 227)
  const c = await called('codex')
  const flag = (f: string) => c.args[c.args.indexOf(f) + 1]
  assert.equal(c.args[0], 'exec')
  assert.ok(c.args.includes('--json'))
  assert.equal(flag('--sandbox'), 'read-only')
  assert.equal(flag('--model'), 'gpt-6-luna')
  for (const f of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) assert.ok(c.args.includes(f), f)
  for (const v of ['approval_policy=never', 'web_search=disabled', 'project_doc_max_bytes=0', 'include_environment_context=false']) assert.ok(c.args.includes(v), v)
  const off = c.args.flatMap((a: string, i: number) => (a === '--disable' ? [c.args[i + 1]] : []))
  for (const f of ['shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'apps', 'plugins', 'browser_use', 'computer_use']) assert.ok(off.includes(f), f)
  assert.equal(c.args.at(-1), '-')
  assert.equal(c.input, 'hi')
  assert.match(c.instructions, /^You are navi\./)
  assert.match(c.instructions, /"name":"list_dir"/)
  assert.match(c.instructions, /<tool_call>/)
  assert.ok(c.cwd.endsWith(flag('-C').split('/').at(-1)), 'run in its own empty directory')
})

// MOD-62: a <tool_call> block is a tool call, for navi to run
test('a tool call written in the answer comes back as a tool call', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('claude', claudeText('Looking.\n\n<tool_call>\n{"name": "list_dir", "arguments": {"path": "/tmp"}}\n</tool_call>'))
  const r = await generateText({ model: auto({ provider: 'claude' }), prompt: 'list /tmp', tools: { list_dir: listDir } })
  assert.equal(r.finishReason, 'tool-calls')
  assert.equal(r.toolCalls.length, 1)
  assert.equal(r.toolCalls[0].toolName, 'list_dir')
  assert.deepEqual(r.toolCalls[0].input, { path: '/tmp' })
  assert.equal(r.text, 'Looking.')
  assert.equal(r.usage.inputTokens, 997)
  assert.equal(r.usage.cachedInputTokens, 100)
  assert.equal(r.usage.outputTokens, 47)
})

// MOD-62: streamed, the text goes on as it comes and the block never shows
test('streamed, the text arrives in pieces and the call block is held back', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('codex', [
    { type: 'item.completed', item: { type: 'reasoning', text: 'Need the listing.' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'On it.\n<tool_call>\n{"name":"list_dir","arguments":{"path":"/tmp"}}\n</tool_call>' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ])
  const s = streamText({ model: auto({ provider: 'codex' }), prompt: 'list /tmp', tools: { list_dir: listDir } })
  let text = ''
  let reasoning = ''
  const calls: unknown[] = []
  for await (const p of s.fullStream) {
    if (p.type === 'text-delta') text += p.text
    if (p.type === 'reasoning-delta') reasoning += p.text
    if (p.type === 'tool-call') calls.push(p.input)
  }
  assert.equal(text, 'On it.')
  assert.equal(reasoning, 'Need the listing.')
  assert.deepEqual(calls, [{ path: '/tmp' }])
})

test('the holder lets text through and stops at a tool call split across pieces', () => {
  const plain = new Holder()
  assert.equal(plain.push('Done.\n'), 'Done.')
  assert.equal(plain.end().text, '\n')
  const h = new Holder()
  assert.equal(h.push('Sure. <to'), 'Sure.')
  assert.equal(h.push('day> is fine \n\n<tool_'), ' <today> is fine')
  assert.equal(h.push('call>{"name":"x","arguments":{}}</tool_call>'), '')
  const end = h.end()
  assert.equal(end.text, '')
  assert.equal(end.calls[0].toolName, 'x')
  assert.equal(end.calls[0].input, '{}')
})

test('a block that is not a call stays text', () => {
  assert.deepEqual(parseCalls('see <tool_call>not json</tool_call>').calls, [])
  assert.equal(parseCalls('see <tool_call>not json</tool_call>').text, 'see <tool_call>not json</tool_call>')
  const fenced = parseCalls('<tool_call>\n```json\n{"name":"a","arguments":{"n":1}}\n```\n</tool_call>')
  assert.equal(fenced.calls[0].input, '{"n":1}')
})

const tools = [
  {
    type: 'function',
    name: 'grep',
    inputSchema: {
      type: 'object',
      properties: { pattern: { type: 'string' }, path: { type: 'string' }, limit: { type: 'number' }, flags: { type: 'array', items: { type: 'string' } }, deep: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } },
    },
  },
] as any
const read = (answer: string) => {
  const { text, calls } = parseCalls(answer, tools)
  return { text, calls: calls.map((c) => [c.toolName, JSON.parse(c.input)]) }
}
const grep = (pattern: string) => `<invoke name="grep">\n<parameter name="pattern">${pattern}</parameter>\n</invoke>\n`

// MOD-65: Claude's own form, with the opening tag it leaves out or not
test('calls in Claude\'s own form are read, several at once', () => {
  assert.deepEqual(read(`Looking.\n\n<function_calls>\n${grep('a')}${grep('b')}</function_calls>`), { text: 'Looking.', calls: [['grep', { pattern: 'a' }], ['grep', { pattern: 'b' }]] })
  assert.deepEqual(read(`${grep('a')}</invoke>\n`), { text: '', calls: [['grep', { pattern: 'a' }]] })
})

test('a value is what its schema says, and text stays exactly as written', () => {
  const call = '<invoke name="grep"><parameter name="pattern">42</parameter><parameter name="path">\n  {"a": 1}\n</parameter><parameter name="limit">3</parameter><parameter name="flags">["i"]</parameter><parameter name="deep">true</parameter></invoke>'
  assert.deepEqual(read(call).calls, [['grep', { pattern: '42', path: '\n  {"a": 1}\n', limit: 3, flags: ['i'], deep: true }]])
  const nested = 'see <invoke name="x"> and </parameter> here'
  assert.deepEqual(read(grep(nested)).calls, [['grep', { pattern: nested }]])
  assert.deepEqual(read('<invoke name="grep"><parameter name="limit">many</parameter></invoke>').calls, [['grep', { limit: 'many' }]])
})

test('a call written twice, in one form or both, is one call', () => {
  assert.deepEqual(read(`${grep('a').repeat(150)}`).calls, [['grep', { pattern: 'a' }]])
  assert.deepEqual(read(`${grep('a')}\nI need the format given.\n<tool_call>\n{"name": "grep", "arguments": {"pattern": "a"}}\n</tool_call>`), { text: '', calls: [['grep', { pattern: 'a' }]] })
})

test('what follows the end of the calls is dropped', () => {
  assert.deepEqual(read(`<function_calls>\n${grep('a')}</function_calls>\n<tool_result>made up</tool_result>\n${grep('b')}`), { text: '', calls: [['grep', { pattern: 'a' }]] })
})

test('a value may hold calls itself, and none of them is run', () => {
  const example = `${grep('x')}and\n${grep('y')}`
  assert.deepEqual(read(`<function_calls>\n<invoke name="grep">\n<parameter name="path">${example}</parameter>\n<parameter name="pattern">a</parameter>\n</invoke>\n</function_calls>`).calls, [['grep', { path: example, pattern: 'a' }]])
  // Cut short, or its end in doubt: nothing of it is a call.
  for (const answer of [`<invoke name="grep">\n<parameter name="path">${example}`, `<invoke name="grep">\n<parameter name="path">a </parameter></parameter>\n</invoke> b ${grep('x')}</parameter>\n</invoke>`])
    assert.deepEqual(read(answer), { text: answer, calls: [] })
  assert.deepEqual(read(`<tool_call>{"name": "grep", "arguments": {"pattern": "${grep('x')}</tool_call>`).calls, [])
})

test('an example of a call, or one of no tool given, stays text', () => {
  for (const answer of [`Like this:\n\n\`\`\`xml\n${grep('a')}\`\`\`\n\nIt searches.`, `Write \`${grep('a').trim()}\` to search.`, '<invoke name="rm"><parameter name="path">/</parameter></invoke>'])
    assert.deepEqual(read(answer), { text: answer, calls: [] })
})

test('blocks one after another are all read; the same <tool_call> twice is two calls', () => {
  assert.deepEqual(read(`<function_calls>\n${grep('a')}</function_calls>\n<function_calls>\n${grep('b')}</function_calls>`).calls.length, 2)
  assert.deepEqual(read(`<tool_call>\n${grep('a')}</tool_call>`), { text: '', calls: [['grep', { pattern: 'a' }]] })
  assert.equal(read('<tool_call>{"name": "press", "arguments": {"key": "Tab"}}</tool_call>\n'.repeat(2)).calls.length, 2)
})

test('null, unions and references are read as their schema allows', () => {
  const t = [{ type: 'function', name: 't', inputSchema: { $defs: { o: { type: 'object' } }, properties: { n: { anyOf: [{ type: 'number' }, { type: 'null' }] }, s: { type: ['string', 'null'] }, l: { anyOf: [{ type: 'string' }, { type: 'array' }] }, r: { $ref: '#/$defs/o' }, any: {} } } }] as any
  const of = (key: string, value: string) => JSON.parse(parseCalls(`<invoke name="t"><parameter name="${key}">${value}</parameter></invoke>`, t).calls[0].input)[key]
  assert.equal(of('n', 'null'), null)
  assert.equal(of('s', 'null'), null)
  assert.equal(of('s', '42'), '42')
  assert.deepEqual(of('l', '["a"]'), ['a'])
  assert.equal(of('l', 'a'), 'a')
  assert.deepEqual(of('r', '{"a":1}'), { a: 1 })
  assert.deepEqual(of('any', '[1]'), [1])
})

test('a call cut short, or with no tools to call, stays text', () => {
  const cut = '<invoke name="grep">\n<parameter name="pattern">a'
  assert.deepEqual(read(cut), { text: cut, calls: [] })
  assert.deepEqual(parseCalls(grep('a')), { text: grep('a'), calls: [], dropped: false })
})

// MOD-65: it never shows, split across pieces or not
test('a call in Claude\'s own form comes back as a tool call, streamed', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('claude', claudeText('Looking.\n\n<invoke name="list_dir">\n<parameter name="path">/tmp</parameter>\n</invoke>\n</function_calls>'))
  const s = streamText({ model: auto({ provider: 'claude' }), prompt: 'list /tmp', tools: { list_dir: listDir } })
  let text = ''
  const calls: unknown[] = []
  for await (const p of s.fullStream) {
    if (p.type === 'text-delta') text += p.text
    if (p.type === 'tool-call') calls.push(p.input)
  }
  assert.equal(text, 'Looking.')
  assert.deepEqual(calls, [{ path: '/tmp' }])
  assert.equal(await s.finishReason, 'tool-calls')
})

// MOD-62: earlier turns, with their calls and results, go as one transcript
test('the conversation goes as a transcript, calls and results in tags', () => {
  const asked = (cli: 'claude' | 'codex') => toAsked({
    prompt: [
      { role: 'system', content: 'You are navi.' },
      { role: 'user', content: [{ type: 'text', text: 'list /tmp' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'secret' }, { type: 'tool-call', toolCallId: 'c1', toolName: 'list_dir', input: { path: '/tmp' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'list_dir', output: { type: 'text', value: 'a.txt' } }] },
    ] as any,
  }, cli)
  assert.equal(asked('codex').system, 'You are navi.')
  const said = (cli: 'claude' | 'codex') => asked(cli).parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
  const text = said('codex')
  assert.match(text, /<user>\nlist \/tmp\n<\/user>/)
  assert.match(text, /<tool_call>\n\{"id": "c1", "name": "list_dir", "arguments": \{"path":"\/tmp"\}\}\n<\/tool_call>/)
  assert.match(text, /<tool_result id="c1" name="list_dir">\na.txt\n<\/tool_result>/)
  // MOD-65: as the model is asked to write them.
  assert.match(said('claude'), /<function_calls>\n<invoke name="list_dir">\n<parameter name="path">\/tmp<\/parameter>\n<\/invoke>\n<\/function_calls>/)
  assert.doesNotMatch(text, /secret/)
})

// MOD-65: results come as they finish; Claude's calls have no id to tell them by
test('several calls go in one block, their results in the same order', () => {
  const call = (id: string, input: unknown) => ({ type: 'tool-call', toolCallId: id, toolName: 'read_file', input })
  const result = (id: string) => ({ type: 'tool-result', toolCallId: id, toolName: 'read_file', output: { type: 'text', value: `of ${id}` } })
  const { parts } = toAsked({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }, { role: 'assistant', content: [call('c1', { path: 'a' }), call('c2', '{"pa')] }, { role: 'tool', content: [result('c2'), result('c1')] }] as any }, 'claude')
  const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
  assert.match(text, /<function_calls>\n<invoke name="read_file">\n<parameter name="path">a<\/parameter>\n<\/invoke>\n<invoke name="read_file">\n<parameter name="input">\{"pa<\/parameter>\n<\/invoke>\n<\/function_calls>/)
  assert.ok(text.indexOf('of c1') < text.indexOf('of c2'))
})

const fails = (p: PromiseLike<unknown>) => Promise.resolve(p).then(() => assert.fail('it answered'), (e) => e)

// MOD-64: not installed, or not logged in, fails the link with how to fix it
test('a command not installed or not logged in fails the link and says what to run', async () => {
  const { diagnose, reset } = await import('../src/index.ts')
  await writeFile(join(dir, 'claude.out-of-login'), '')
  assert.equal(await diagnose({ provider: 'claude' }), 'Claude Code is not logged in; run `claude auth login`')
  await writeFile(join(dir, 'codex.out-of-login'), '')
  assert.equal(await diagnose({ provider: 'codex' }), 'Codex is not logged in; run `codex login`')
  process.env.PATH = dirname(process.execPath)
  reset()
  assert.equal(await diagnose({ provider: 'claude' }), 'Claude Code is not installed (no `claude` on PATH)')
})

// MOD-64: a run's failure is a call's trouble, so the chain moves on and says why
test('a failed run is a CallError: logged out is key, a usage limit busy', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('claude', [
    { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } },
    { type: 'result', is_error: true, result: 'Not logged in · Please run /login', api_error_status: null },
  ], 1)
  let e = await fails(generateText({ model: auto({ provider: 'claude' }), prompt: 'hi', maxRetries: 0 }))
  assert.ok(e instanceof CallError, String(e))
  assert.equal(e.trouble, 'key')
  assert.match(e.detail, /run `claude auth login`/)

  await stub('claude', [
    { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your limit · resets 3pm" }] } },
    { type: 'result', is_error: true, result: "You've hit your limit · resets 3pm", api_error_status: 429 },
  ], 1)
  e = await fails(generateText({ model: auto({ provider: 'claude' }), prompt: 'hi', maxRetries: 0 }))
  assert.equal(e.trouble, 'busy')
  assert.equal(e.detail, "You've hit your limit · resets 3pm")

  await stub('codex', [
    { type: 'error', message: 'Reconnecting... 1/5' },
    { type: 'turn.failed', error: { message: "unexpected status 429 Too Many Requests: You've hit your usage limit." } },
  ], 1)
  e = await fails(generateText({ model: auto({ provider: 'codex' }), prompt: 'hi', maxRetries: 0 }))
  assert.equal(e.trouble, 'busy')

  await stub('codex', [{ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }], 1)
  e = await fails(generateText({ model: auto({ provider: 'codex' }), prompt: 'hi', maxRetries: 0 }))
  assert.equal(e.trouble, 'key')
  assert.match(e.detail, /run `codex login`/)

  await stub('codex', [{ type: 'turn.failed', error: { message: "The 'gpt-9' model is not supported when using Codex with a ChatGPT account." } }], 1)
  e = await fails(generateText({ model: auto({ provider: 'codex', model: 'gpt-9' }), prompt: 'hi', maxRetries: 0 }))
  assert.equal(e.trouble, 'gone')
})

// MOD-40: a run that fails before its answer starts rejects the stream call itself
test('a streamed run that fails before answering rejects doStream', async () => {
  const { auto } = await import('../src/index.ts')
  await stub('codex', [{ type: 'turn.failed', error: { message: 'unexpected status 503 Service Unavailable' } }], 1)
  const e = await fails(auto({ provider: 'codex' }).doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
  assert.ok(e instanceof CallError)
  assert.equal(e.trouble, 'busy')
})

// MOD-61: the command is never a rung of its own: only a link naming it reaches it
test('a command is reached only by its own name', async () => {
  const { probe } = await import('../src/index.ts')
  const { rungsFor } = await import('../src/resolve.ts')
  for (const scope of [undefined, 'keyed', 'local', 'running'] as const) assert.ok(!(rungsFor(scope) as string[]).includes('cli'))
  const r = await probe({ provider: 'claude' })
  assert.equal(r?.rung, 'cli')
  assert.equal(r?.local, false)
  // SRV-11: no endpoint to pass a request to.
  const { route } = await import('../src/index.ts')
  assert.equal(await route({ provider: 'claude' }), null)
})

// MOD-66
const readCall = (path: string) => `<function_calls>\n<invoke name="list_dir">\n<parameter name="path">${path}</parameter>\n</invoke>\n</function_calls>`
const said = (c: any) => JSON.parse(c.input).message.content.map((p: any) => p.text).join('')
const askWith = async (messages: any[], system = 'You are navi.') => {
  const { auto } = await import('../src/index.ts')
  const { response, text } = await generateText({ model: auto({ provider: 'claude' }), system, messages, tools: { list_dir: listDir } })
  return { text, messages: [...messages, ...response.messages] as any[], run: await called('claude') }
}
const resultFor = (messages: any[], value: string) => {
  const call = messages.at(-1).content.find((p: any) => p.type === 'tool-call')
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.toolCallId, toolName: 'list_dir', output: { type: 'text', value } }] }
}

test('a conversation goes on in the claude it began in, sent only what is new', async () => {
  await stub('claude', claudeText(readCall('a')))
  const one = await askWith([{ role: 'user', content: 'list a' }])
  await stub('claude', claudeText('One file.'))
  const two = await askWith([...one.messages, resultFor(one.messages, 'x.txt')])
  assert.equal(two.text, 'One file.')
  assert.equal(two.run.pid, one.run.pid)
  assert.match(said(two.run), /^\s*<tool_result id="call_\w+" name="list_dir">\nx\.txt\n<\/tool_result>\s*$/)
  const three = await askWith([...two.messages, { role: 'user', content: 'and b?' }])
  assert.equal(three.run.pid, one.run.pid)
  assert.equal(said(three.run), 'and b?')
})

test('a conversation that is not exactly the one kept starts a claude of its own', async () => {
  const begin = async () => {
    await stub('claude', claudeText(readCall('a')))
    const one = await askWith([{ role: 'user', content: 'list a' }])
    await stub('claude', claudeText('ok'))
    return { pid: one.run.pid, next: [...one.messages, resultFor(one.messages, 'x.txt')] }
  }
  const fresh = async (next: any[], pid: number, system?: string) => {
    const { run } = await askWith(next, system)
    assert.notEqual(run.pid, pid)
    assert.match(said(run), /^The conversation so far/)
  }
  let b = await begin()
  await fresh([{ role: 'user', content: 'list c' }, ...b.next.slice(1)], b.pid)
  b = await begin()
  await fresh(b.next, b.pid, 'You are someone else.')
  b = await begin()
  await fresh([b.next[0], { role: 'assistant', content: 'No.' }, { role: 'user', content: 'why?' }], b.pid)
})

test('a claude that said more than was passed on, or has died, is not gone on with', async () => {
  await stub('claude', claudeText(`${readCall('a')}\n<tool_result>made up</tool_result>`))
  const one = await askWith([{ role: 'user', content: 'list a' }])
  await stub('claude', claudeText(readCall('b')))
  const two = await askWith([...one.messages, resultFor(one.messages, 'x.txt')])
  assert.notEqual(two.run.pid, one.run.pid)
  process.kill(two.run.pid, 'SIGKILL')
  await stub('claude', claudeText('done'))
  const three = await askWith([...two.messages, resultFor(two.messages, 'y.txt')])
  assert.equal(three.text, 'done')
  assert.notEqual(three.run.pid, two.run.pid)
})

test('a kept claude that cannot take more is left for a new one, unless that would fail too', async () => {
  const begin = async () => {
    await stub('claude', claudeText(readCall('a')))
    const one = await askWith([{ role: 'user', content: 'list a' }])
    return { pid: one.run.pid, next: [...one.messages, resultFor(one.messages, 'x.txt')] }
  }
  // Only a claude that holds the conversation already fails.
  const failing = async (words: string) => writeFile(join(dir, 'claude.later'), JSON.stringify({ type: 'result', is_error: true, result: words }) + '\n')
  let b = await begin()
  await stub('claude', claudeText('done'))
  await failing('Prompt is too long')
  const two = await askWith(b.next)
  assert.equal(two.text, 'done')
  assert.notEqual(two.run.pid, b.pid)
  b = await begin()
  await failing('usage limit reached')
  await assert.rejects(askWith(b.next), /usage limit/)
  assert.equal((await called('claude')).pid, b.pid)
})

test('several new messages are told apart, and one with nothing claude can take starts afresh', async () => {
  await stub('claude', claudeText('Hello.'))
  const one = await askWith([{ role: 'user', content: 'hi' }])
  const two = await askWith([...one.messages, { role: 'user', content: 'look at src/a' }, { role: 'user', content: 'then run the tests' }])
  assert.equal(two.run.pid, one.run.pid)
  assert.match(said(two.run), /<user>\nlook at src\/a\n<\/user>\n\n<user>\nthen run the tests\n<\/user>/)
  const pdf = { type: 'file', data: new Uint8Array([1]), mediaType: 'application/pdf' }
  const three = await askWith([...two.messages, { role: 'user', content: [pdf] }])
  assert.notEqual(three.run.pid, one.run.pid)
  assert.match(said(three.run), /^The conversation so far/)
})

test('a call left out between two others counts as dropped', () => {
  const call = (path: string) => `<invoke name="grep"><parameter name="path">${path}</parameter></invoke>`
  const read = (answer: string) => {
    const { calls, dropped } = parseCalls(answer, [{ type: 'function', name: 'grep', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }])
    return [calls.length, dropped]
  }
  assert.deepEqual(read(`<function_calls>${call('a')}\n${call('b')}</function_calls>`), [2, false])
  assert.deepEqual(read(`${call('a')}${call('a')}${call('b')}`), [2, true])
  assert.deepEqual(read(`${call('a')}<tool_result>made up</tool_result>${call('b')}`), [2, true])
})

test('a kept claude does not keep the program that asked it running, and ends with it', async () => {
  await stub('claude', claudeText('Hello.'))
  const script = join(dir, 'ask.mts')
  await writeFile(
    script,
    `import { generateText, jsonSchema, tool } from ${JSON.stringify(import.meta.resolve('ai'))}
import { auto } from ${JSON.stringify(import.meta.resolve('../src/index.ts'))}
await generateText({ model: auto({ provider: 'claude' }), prompt: 'hi', tools: { t: tool({ inputSchema: jsonSchema({ type: 'object' }) }) } })`,
  )
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script], { stdio: 'inherit' })
  const ended = await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 15_000, 'still running').unref())])
  child.kill()
  assert.equal(ended, 0)
  const { pid, cwd } = await called('claude')
  await new Promise((r) => setTimeout(r, 200))
  assert.throws(() => process.kill(pid, 0))
  assert.ok(!existsSync(cwd))
})
