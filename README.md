# neorouter

An [AI SDK](https://ai-sdk.dev) provider that finds a model to talk to by itself: a server already
running (Ollama, LM Studio, llama.cpp, vLLM, Jan), a runtime it can launch, or the hosted provider
you chose. The caller never names a model, a URL or a key.

```ts
import { generateText } from 'ai'
import { auto } from 'neorouter'

const { text } = await generateText({ model: auto(), prompt: 'Hello' })
```

Not on npm yet; install from GitHub:

```bash
npm install github:Jeanno-Labs/neorouter
```

How it resolves and ranks models: [NAVI.md](NAVI.md). Used by
[navi](https://github.com/Jeanno-Labs/navi) and [neosh](https://github.com/Jeanno-Labs/neosh).
