# neorouter

`auto()` returns an AI SDK LanguageModelV2 that resolves a backend on first use,
so the caller never names a model, a URL, or a key.

Resolution goes down three rungs, in order:

1. **reachable** — a server already listening on a standard local port (ollama, LM Studio,
   llama.cpp, vLLM, Jan)
2. **launched** — a runtime installed but idle, which it starts itself
3. **hosted** — OpenRouter when a key is present, then a keyless endpoint, used only when
   there is nothing local and nothing narrower was asked for

It then ranks the models that backend offers and picks the largest that fits the
machine's memory, or the smallest usable one with `auto({ prefer: 'fast' })`.
Models think as their server would by default; `auto({ think: false })`, or
`providerOptions: { neorouter: { think: false } }` on one call, asks a
reasoning model to skip thinking. Thinking a server streams apart from the
answer (`reasoning_content`) comes back as reasoning parts, not text.

`auto({ provider, model })` skips the rungs and talks to one hosted provider or
custom endpoint, failing rather than falling anywhere else. The providers
(OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI) are
one list in `src/providers.ts`, each through its OpenAI-compatible API. A key is
read from the provider's usual variable (`ANTHROPIC_API_KEY`, …) first, then
`~/.navi/config.json`; a custom endpoint is any OpenAI-compatible server,
including one on another machine:

    {
      "keys": { "anthropic": "sk-ant-..." },
      "custom": { "homelab": { "baseURL": "http://my-server:8000/v1", "key": "..." } }
    }

`auto({ provider: 'claude' })` and `auto({ provider: 'codex' })` run the Claude
Code or Codex command, on the user's own login, so a subscription
answers with no key (`src/clis.ts`; navi's MOD-60 to MOD-64). `model` is passed
as `--model`; left out, the command picks. The command's own tools are off
(claude `--tools ""`, codex `--sandbox read-only` with its tool features
disabled), it runs in an empty directory, and the caller's tools are written
into the system prompt: the model ends its reply with calls written as text,
which come back as tool calls, streamed or not. Claude is asked for its own
`<invoke>` form, which it writes whatever it is asked for, and Codex for JSON in
`<tool_call>`; both are read from either (MOD-65). Only a caller naming one gets
one; no rung reaches it, since every call counts against the subscription. Not
installed or not logged in fails resolution; a run that fails throws a
`CallError` (`key` when logged out, `busy` at a usage limit). `route()` has no
endpoint for it and returns null.

Codex runs once per call. Claude, where the call has tools, is kept open and sent
only what is new when the next call goes on from exactly what it holds
(`src/live.ts`, MOD-66): asked afresh every step, only the system prompt came from
its cache, since the one mark it puts in a conversation is after a note of its own
that names a new directory each run.

What a process has resolved is remembered, but only while this file stays as
it was: edit a key or an endpoint and a long-running process picks it up at its
next request, with no restart.

A pinned model must be in the server's live model list. Without one, only
OpenRouter has a pick: the roomiest free chat model in its catalogue.
`checkKey` and `fetchModels` tell a refused key from no network, for setup.

A call to a hosted or custom server is tried again three times (1.5, 3, 6 s) on
no connection, 402, 408, 409, 425, 429, 5xx or 529; `providerOptions.neorouter.retries`
asks for fewer. A call that still fails throws a `CallError` whose `trouble` says what
kind (`unreachable`, `key`, `gone`, `busy`, `loading`, `credit`, `server`, `request`)
and whose `detail` is the status and the server's own words, without the URL, so a
caller can move on to another model and say why (navi's MOD-40, MOD-41).

Which backend answered is announced once on stderr, so a local-looking call that
quietly went to the network cannot pass unnoticed.

Tool calling works on the non-streaming path only; `doStream` still warns.
