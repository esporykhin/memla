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
 *   MEMLA_DB           - path to SQLite file (default: ~/.memla/memla.db)
 *   MEMLA_NAMESPACE    - namespace (default: memla)
 *   MEMLA_OLLAMA       - Ollama base URL (default: http://localhost:11434)
 *   MEMLA_EMBED_MODEL  - embedding model (default: nomic-embed-text)
 *   MEMLA_INTERVAL_H   - interval in hours (default: 24)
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
const ollamaUrl = process.env.MEMLA_OLLAMA ?? 'http://localhost:11434'
const embedModel = process.env.MEMLA_EMBED_MODEL ?? 'nomic-embed-text'
const intervalHours = Number(getArg('--interval-hours') ?? process.env.MEMLA_INTERVAL_H ?? '24')

const log = (msg: string) => process.stderr.write(`[memla-daemon] ${new Date().toISOString()} ${msg}\n`)

// ── Embedding provider (Ollama) ───────────────────────────────────────────────

const ollamaProvider: EmbeddingProvider = {
  async embed(text: string): Promise<number[]> {
    const res = await fetch(`${ollamaUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: embedModel, prompt: text }),
    })
    if (!res.ok) throw new Error(`Ollama error: ${res.status} ${await res.text()}`)
    const json = await res.json() as { embedding: number[] }
    return json.embedding
  },
}

// ── Main ──────────────────────────────────────────────────────────────────────

log(`Starting. DB: ${dbPath}, namespace: ${namespace}, interval: ${intervalHours}h`)

const store = new DataStore(dbPath, namespace, namespace, ollamaProvider)
const enricher = new Enricher(store, ollamaProvider, log)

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
