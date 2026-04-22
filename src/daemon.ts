#!/usr/bin/env node
/**
 * memla daemon
 *
 * Runs embedding enrichment once on startup, then every 24 hours.
 *
 * Usage:
 *   node dist/daemon.js [--db /path/to/memla.db] [--namespace agent-name] [--interval-hours 24]
 *
 * Environment:
 *   MEMLA_DB              - path to SQLite file (default: ~/.memla/memla.db)
 *   MEMLA_NAMESPACE       - namespace (default: memla)
 *   MEMLA_INTERVAL_H      - interval in hours (default: 24)
 *
 *   Embedding providers (pick one):
 *   MEMLA_OPENROUTER_KEY  - OpenRouter API key (recommended)
 *   MEMLA_OPENAI_KEY      - OpenAI API key
 *   MEMLA_OLLAMA          - Ollama base URL for local embeddings
 *
 *   MEMLA_EMBED_MODEL     - override embedding model
 */

import { homedir } from 'os'
import { join } from 'path'
import { DataStore, type EmbeddingProvider } from './store.js'
import { Enricher } from './enricher.js'

// ── Config ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const getArg = (flag: string) => {
  const i = argv.indexOf(flag)
  return i !== -1 ? argv[i + 1] : undefined
}

const dbPath = getArg('--db') ?? process.env.MEMLA_DB ?? join(homedir(), '.memla', 'memla.db')
const namespace = getArg('--namespace') ?? process.env.MEMLA_NAMESPACE ?? 'memla'
const intervalHours = Number(getArg('--interval-hours') ?? process.env.MEMLA_INTERVAL_H ?? '24')

const log = (msg: string) => process.stderr.write(`[memla-daemon] ${new Date().toISOString()} ${msg}\n`)

// ── Embedding providers ───────────────────────────────────────────────────────

function resolveEmbeddingProvider(): EmbeddingProvider {
  const openrouterKey = process.env.MEMLA_OPENROUTER_KEY
  const openaiKey = process.env.MEMLA_OPENAI_KEY
  const ollamaUrl = process.env.MEMLA_OLLAMA

  if (openrouterKey) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'openai/text-embedding-3-small'
    log(`Using OpenRouter embeddings (${model})`)
    return {
      async embed(text: string): Promise<number[]> {
        const res = await fetch('https://openrouter.ai/api/v1/embeddings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openrouterKey}` },
          body: JSON.stringify({ model, input: text }),
        })
        if (!res.ok) throw new Error(`OpenRouter error: ${res.status} ${await res.text()}`)
        const json = await res.json() as { data: { embedding: number[] }[] }
        return json.data[0].embedding
      },
    }
  }
  if (openaiKey) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'text-embedding-3-small'
    log(`Using OpenAI embeddings (${model})`)
    return {
      async embed(text: string): Promise<number[]> {
        const res = await fetch('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` },
          body: JSON.stringify({ model, input: text }),
        })
        if (!res.ok) throw new Error(`OpenAI error: ${res.status} ${await res.text()}`)
        const json = await res.json() as { data: { embedding: number[] }[] }
        return json.data[0].embedding
      },
    }
  }
  if (ollamaUrl) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'nomic-embed-text'
    log(`Using Ollama embeddings (${model}) at ${ollamaUrl}`)
    return {
      async embed(text: string): Promise<number[]> {
        const res = await fetch(`${ollamaUrl}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: text }),
        })
        if (!res.ok) throw new Error(`Ollama error: ${res.status} ${await res.text()}`)
        const json = await res.json() as { embedding: number[] }
        return json.embedding
      },
    }
  }
  throw new Error('No embedding provider configured. Set MEMLA_OPENROUTER_KEY, MEMLA_OPENAI_KEY, or MEMLA_OLLAMA.')
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Starting. DB: ${dbPath}, namespace: ${namespace}, interval: ${intervalHours}h`)

const embeddingProvider = resolveEmbeddingProvider()
const store = new DataStore(dbPath, namespace, namespace, embeddingProvider)
const enricher = new Enricher(store, embeddingProvider, log)

async function tick() {
  log('Running enrichment...')
  try {
    const stats = await enricher.run()
    log(`Done: tables=${stats.tables} embedded=${stats.embedded} skipped=${stats.skipped} errors=${stats.errors} duration=${stats.durationMs}ms`)
  } catch (err) {
    log(`Fatal enrichment error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// Run immediately on startup, then on schedule
await tick()

const intervalMs = intervalHours * 60 * 60 * 1000
setInterval(tick, intervalMs)

log(`Next run in ${intervalHours}h. Daemon is running (PID ${process.pid}).`)

// Keep process alive
process.on('SIGTERM', () => { log('Received SIGTERM, shutting down.'); store.close(); process.exit(0) })
process.on('SIGINT', () => { log('Received SIGINT, shutting down.'); store.close(); process.exit(0) })
