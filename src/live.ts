import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider'

/**
 * Runs of `claude` kept open between the steps of a conversation (MOD-66).
 * Asked again from the start each step, nothing would come from its cache:
 * the command marks only a note of its own after the prompt, new every run.
 */

type Message = LanguageModelV2CallOptions['prompt'][number]

export interface Run {
  child: ChildProcess
  dir: string
  lines: AsyncGenerator<string>
  exited: Promise<number | null>
  stderr: () => string
  spawnError: () => Error | undefined
}

interface Kept {
  run: Run
  key: string
  /** The messages it holds, and what it last answered. */
  said: string[]
  reply: { text: string; calls: string[] }
  timer: NodeJS.Timeout
}

/** As long as a tool may reasonably take, or a user to ask the next thing. */
const IDLE = 10 * 60_000
const MOST = 4

const kept = new Set<Kept>()
let watching = false

export function print(m: Message): string {
  const json = JSON.stringify(m, function (key, value) {
    if (key === 'providerOptions') return undefined
    const raw = this[key]
    return raw instanceof Uint8Array ? Buffer.from(raw).toString('base64') : value
  })
  return createHash('sha256').update(json).digest('base64')
}

const textOf = (m: Message) => (m.role === 'assistant' ? m.content.map((p) => (p.type === 'text' ? p.text : '')).join('').trim() : '')
const callsOf = (m: Message) => (m.role === 'assistant' ? m.content.flatMap((p) => (p.type === 'tool-call' ? [p.toolCallId] : [])) : [])

function hold(run: Run, on: boolean) {
  for (const s of [run.child, run.child.stdin, run.child.stdout, run.child.stderr] as any[]) on ? s?.ref?.() : s?.unref?.()
}

export function close(run: Run) {
  if (run.child.exitCode === null) run.child.kill('SIGTERM')
  try {
    rmSync(run.dir, { recursive: true, force: true })
  } catch {
    // It may still be writing there as it ends; an empty folder left behind is no reason to fail an answer.
  }
}

function drop(k: Kept) {
  clearTimeout(k.timer)
  kept.delete(k)
}

/** Closes every run kept open. */
export function closeAll() {
  for (const k of kept) {
    drop(k)
    close(k.run)
  }
}

/** The run holding exactly this conversation so far, and how many of its messages it holds. */
export function take(key: string, messages: Message[]): { run: Run; from: number } | null {
  for (const k of kept) {
    if (k.run.child.exitCode !== null || k.run.child.signalCode !== null) {
      drop(k)
      close(k.run)
      continue
    }
    const at = k.said.length
    const answer = messages[at]
    if (k.key !== key || messages.length < at + 2 || answer.role !== 'assistant') continue
    if (messages.slice(at + 1).some((m) => m.role === 'assistant')) continue
    if (textOf(answer) !== k.reply.text || callsOf(answer).join() !== k.reply.calls.join()) continue
    if (k.said.some((s, i) => s !== print(messages[i]))) continue
    drop(k)
    hold(k.run, true)
    return { run: k.run, from: at + 1 }
  }
  return null
}

/** Keeps a run for the conversation's next step, without keeping this process up for it. */
export function keep(run: Run, key: string, messages: Message[], reply: { text: string; calls: string[] }) {
  if (!watching) process.on('exit', closeAll)
  watching = true
  const k: Kept = {
    run,
    key,
    said: messages.map(print),
    reply: { text: reply.text.trim(), calls: reply.calls },
    timer: setTimeout(() => {
      drop(k)
      close(run)
    }, IDLE),
  }
  k.timer.unref()
  hold(run, false)
  kept.add(k)
  if (kept.size > MOST) {
    const [oldest] = kept
    drop(oldest)
    close(oldest.run)
  }
}
