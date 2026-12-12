# Achiote — Hostinger VPS Deployment

Deploy Achiote to the same Hostinger VPS (`187.124.238.235`) that runs Declutter and DialectOS.

## Free keys

Free keys live in the billing database, which the server reads on every request, so they are issued
and revoked while it runs. Run both inside the container, where they get the server's own environment
(the container name is the one in your compose file):

```bash
docker exec achiote npm run --silent key:issue -- --label "who asked"   # prints the raw key once
docker exec achiote npm run --silent key:revoke -- --key ak_0123456789abcdef   # that key answers 401 next
```

A free key allows 3 guided memories a calendar month and no MCP calls. `key:issue` refuses to run
where no billing database exists, because the server only reads one when billing is configured.
`key:revoke` refuses a key that belongs to a billing customer. Neither prints a raw key into a log.

With `ACHIOTE_HOSTED_SITE=true` in the env file, `/app` says under its key field how to ask for a
free key; without it the page never carries that sentence. Keys, customers and credits are all in the
billing database: its default path is the container user's `~/.cache`, which a recreated container
does not keep, so set `ACHIOTE_BILLING_DB` to a file under `/app/data` (the data volume), as
`docs/LAUNCH_RUNBOOK.md` requires.

## Quick Start

1. Copy `env.example` to `env.hostinger` and fill in your values:
   ```bash
   cp env.example env.hostinger
   ```

2. Configure your provider:

   **Cloud (GLM/Z.AI) — default:**
   ```env
   ACHIOTE_ASK_PROVIDER=glm
   GLM_API_KEY=your-key

   # GLM Coding Plan newer models usually use Z.ai's Anthropic-compatible endpoint.
   ACHIOTE_ASK_MODEL=GLM-5.1
   GLM_ENDPOINT_STYLE=anthropic-coding
   GLM_BASE_URL=https://api.z.ai/api/anthropic

   # Older GLM 4.5-family defaults to OpenAI-compatible coding-plan routing
   # unless GLM_ENDPOINT_STYLE is set explicitly for a comparison run.
   # ACHIOTE_ASK_MODEL=GLM-4.5-Air
   # GLM_ENDPOINT_STYLE=openai-coding
   # GLM_OPENAI_BASE_URL=https://api.z.ai/api/coding/paas/v4
   # GLM_MODEL=GLM-4.5-Flash
   ```

   **OpenRouter weak/free cloud models — diagnostic only:**
   ```env
   ACHIOTE_ASK_PROVIDER=openai
   OPENAI_BASE_URL=https://openrouter.ai/api/v1
   OPENAI_API_KEY=your-openrouter-key
   OPENAI_MODEL=openai/gpt-oss-20b:free
   OPENAI_TIMEOUT_MS=240000
   ```

   OpenRouter models are profiled per model, not per provider. `:free` models
   are treated as rate-limit sensitive, and Achiote uses catalog metadata when
   available before assuming native tool support.

   **Local inference via Tailscale — for demo/cost savings:**
   ```env
   ACHIOTE_ASK_PROVIDER=local
   ACHIOTE_ASK_MODEL=your-loaded-model
   LOCAL_INFERENCE_ENDPOINT_STYLE=openai-chat-completions
   LOCAL_INFERENCE_BASE_URL=http://host.docker.internal:1234/v1
   LOCAL_INFERENCE_MODEL=your-loaded-model
   ```

   LM Studio exposes several interfaces. Achiote runtime currently supports `openai-chat-completions` (`/v1/chat/completions`) and `anthropic-messages` (`/v1/messages`). The profiler tracks `openai-responses` (`/v1/responses`) and `native-chat` (`/api/v1/chat`) as diagnostic surfaces, but they are not runtime adapters yet.

3. Deploy:
   ```bash
   docker compose up -d --build
   ```

## Tailscale Setup

The local inference pattern works exactly like Declutter and DialectOS:

1. Your home machine runs an inference server (LM Studio, Ollama, etc.) on port 1234
2. Both your home machine and the VPS are on the same Tailscale network
3. The VPS can reach your home machine via its Tailscale IP (`100.x.x.x`)
4. `host.docker.internal:host-gateway` mapping allows the container to reach the VPS host, which routes through Tailscale

### Option A: Via host.docker.internal (if inference runs on VPS host)

```env
LOCAL_INFERENCE_BASE_URL=http://host.docker.internal:1234/v1
```

### Option B: Via Tailscale IP directly (if inference runs on home machine)

```env
LOCAL_INFERENCE_BASE_URL=http://100.x.x.x:1234/v1
```

Replace `100.x.x.x` with your home machine's Tailscale IP.

## Switching Between Providers

To switch from cloud to local inference (or vice versa):

1. Edit `env.hostinger` with the new provider settings
2. Restart the container:
   ```bash
   docker compose up -d
   ```

No rebuild is needed — the provider is selected at runtime via environment variables.

## Health Check

```bash
curl https://achiote.kyanitelabs.tech/health
```

Expected response:
```json
{
  "status": "ok",
  "version": "0.2.0",
  "authEnabled": true,
  "readiness": {
    "ready": true,
    "status": "ok",
    "checks": [...]
  }
}
```

## Cost Comparison

| Provider | Cost | Latency | Notes |
|----------|------|---------|-------|
| GLM (Z.AI) | ~$0.01-0.05/request | ~2-5s | Cloud API, pay per use |
| Local (Tailscale) | $0 (your hardware) | ~1-10s | Depends on your GPU/CPU |

For demo and development, local inference via Tailscale eliminates API costs entirely.
