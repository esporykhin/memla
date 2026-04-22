#!/usr/bin/env node
/**
 * memla MCP server
 *
 * Usage:
 *   node dist/mcp.js [--db /path/to/memla.db] [--namespace agent-name]
 *
 * Environment:
 *   MEMLA_DB              - path to SQLite file (default: ~/.memla/memla.db)
 *   MEMLA_NAMESPACE       - namespace for this agent (default: memla)
 *
 *   Embedding providers (pick one):
 *   MEMLA_OPENROUTER_KEY  - OpenRouter API key (recommended, uses openai/text-embedding-3-small)
 *   MEMLA_OPENAI_KEY      - OpenAI API key (uses text-embedding-3-small)
 *   MEMLA_OLLAMA          - Ollama base URL for local embeddings (default: http://localhost:11434)
 *
 *   MEMLA_EMBED_MODEL     - override embedding model
 *                           OpenRouter default: openai/text-embedding-3-small
 *                           OpenAI default:     text-embedding-3-small
 *                           Ollama default:     nomic-embed-text
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { homedir } from 'os'
import { join } from 'path'
import { DataStore, type EmbeddingProvider } from './store.js'

// ── Config ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const getArg = (flag: string) => {
  const i = args.indexOf(flag)
  return i !== -1 ? args[i + 1] : undefined
}

const dbPath = getArg('--db') ?? process.env.MEMLA_DB ?? join(homedir(), '.memla', 'memla.db')
const namespace = getArg('--namespace') ?? process.env.MEMLA_NAMESPACE ?? 'memla'

// ── Embedding providers ───────────────────────────────────────────────────────

function makeOpenAICompatibleProvider(baseUrl: string, apiKey: string, model: string): EmbeddingProvider {
  return {
    async embed(text: string): Promise<number[]> {
      const res = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, input: text }),
      })
      if (!res.ok) throw new Error(`Embedding API error: ${res.status} ${await res.text()}`)
      const json = await res.json() as { data: { embedding: number[] }[] }
      return json.data[0].embedding
    },
  }
}

function makeOllamaProvider(baseUrl: string, model: string): EmbeddingProvider {
  return {
    async embed(text: string): Promise<number[]> {
      const res = await fetch(`${baseUrl}/api/embeddings`, {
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

function resolveEmbeddingProvider(): EmbeddingProvider | undefined {
  const openrouterKey = process.env.MEMLA_OPENROUTER_KEY
  const openaiKey = process.env.MEMLA_OPENAI_KEY
  const ollamaUrl = process.env.MEMLA_OLLAMA

  if (openrouterKey) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'openai/text-embedding-3-small'
    return makeOpenAICompatibleProvider('https://openrouter.ai/api/v1', openrouterKey, model)
  }
  if (openaiKey) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'text-embedding-3-small'
    return makeOpenAICompatibleProvider('https://api.openai.com/v1', openaiKey, model)
  }
  if (ollamaUrl) {
    const model = process.env.MEMLA_EMBED_MODEL ?? 'nomic-embed-text'
    return makeOllamaProvider(ollamaUrl, model)
  }
  return undefined
}

// ── DataStore ─────────────────────────────────────────────────────────────────

const store = new DataStore(dbPath, namespace, namespace, resolveEmbeddingProvider())

// ── Tool definition ───────────────────────────────────────────────────────────

const TOOL_SCHEMA = {
  name: 'memla',
  description: `Agent-managed SQLite memory with vector search and graph relations.
Create custom tables, store structured data, search semantically, and link records across tables.

Actions:
  create_table — define a new table with custom schema (columns, types, constraints, indexes)
  insert       — add a row to a table
  upsert       — insert or update based on match columns
  update       — update rows by id or filter
  delete       — delete rows by id or filter
  list         — query rows with optional filters, sorting, pagination
  get          — fetch a single row by id
  count        — count rows optionally filtered
  schema       — discover tables and their structure
  alter_table  — add columns to existing table
  drop_table   — delete a table (owner only)
  grant        — share table access with another namespace
  transfer     — transfer table ownership
  sql          — run raw SELECT for complex queries (JOINs, aggregations)
  embed_row    — generate and store vector embedding for a row's text field (requires Ollama)
  search       — semantic similarity search using embeddings (requires embed_row first)
  relate            — create a directed graph relation between two rows
  unrelate          — delete a relation by id
  related           — get all relations for a row (in/out/both directions)
  set_embed_columns — configure which columns are auto-embedded by the daemon (owner only)`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['create_table', 'insert', 'upsert', 'update', 'delete', 'list', 'get', 'count', 'schema', 'alter_table', 'drop_table', 'grant', 'transfer', 'sql', 'embed_row', 'search', 'relate', 'unrelate', 'related', 'set_embed_columns'],
        description: 'Action to perform',
      },
      table: { type: 'string', description: 'Table name' },
      description: { type: 'string', description: 'Table description (create_table)' },
      columns: {
        type: 'array',
        description: 'Column definitions (create_table)',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            type: { type: 'string', enum: ['text', 'integer', 'real', 'boolean', 'datetime', 'json'] },
            not_null: { type: 'boolean' },
            unique: { type: 'boolean' },
            default: {},
            primary_key: { type: 'boolean' },
            references: { type: 'string' },
          },
          required: ['name', 'type'],
        },
      },
      indexes: {
        type: 'array',
        description: 'Index definitions (create_table)',
        items: {
          type: 'object',
          properties: {
            columns: { type: 'array', items: { type: 'string' } },
            unique: { type: 'boolean' },
          },
          required: ['columns'],
        },
      },
      data: { type: 'object', description: 'Row data (insert, upsert, update)' },
      match_on: { type: 'array', items: { type: 'string' }, description: 'Columns to match for upsert' },
      id: { type: 'number', description: 'Row id' },
      where: { type: 'object', description: 'Filter conditions { field: value }' },
      order_by: { type: 'string', description: 'Sort field, prefix - for DESC' },
      limit: { type: 'number', description: 'Max rows 1-200 (default 50)' },
      offset: { type: 'number', description: 'Skip N rows' },
      add_columns: { type: 'array', description: 'New columns to add (alter_table)', items: { type: 'object' } },
      namespace: { type: 'string', description: 'Target namespace (grant)' },
      new_owner: { type: 'string', description: 'New owner namespace (transfer)' },
      access: { type: 'string', enum: ['read', 'write', 'none'], description: 'Access level (grant)' },
      query: { type: 'string', description: 'SELECT query (sql)' },
      column: { type: 'string', description: 'Column to embed or search (default: "content")' },
      text: { type: 'string', description: 'Text to embed (embed_row — if omitted, reads from column) or search query (search)' },
      min_score: { type: 'number', description: 'Minimum similarity score 0-1 (search, default 0)' },
      from_table: { type: 'string', description: 'Source table (relate)' },
      from_id: { type: 'number', description: 'Source row id (relate)' },
      to_table: { type: 'string', description: 'Target table (relate)' },
      to_id: { type: 'number', description: 'Target row id (relate)' },
      label: { type: 'string', description: 'Relation label (relate, related)' },
      rel_data: { type: 'object', description: 'Extra metadata on the relation (relate)' },
      direction: { type: 'string', enum: ['in', 'out', 'both'], description: 'Relation direction (related, default: both)' },
      embed_columns: { type: 'array', items: { type: 'string' }, description: 'Column names to auto-embed (set_embed_columns). Empty array = disable.' },
    },
    required: ['action'],
  },
}

// ── MCP server ────────────────────────────────────────────────────────────────

const INSTRUCTIONS = `# memla — agent memory

You have access to a persistent, structured memory system via the \`memla\` tool.
Use it to store and retrieve information across sessions.

## When to write

- New facts learned about the user, their projects, preferences, or decisions
- Decisions made and their reasoning
- Solutions to recurring problems
- Entities mentioned: people, projects, services, tools
- Relations between entities

## When to read

- At the start of a session, run \`memla({ action: "schema" })\` to discover existing tables
- Before making a recommendation, search for relevant context
- When the user references something from a past session

## Core patterns

\`\`\`
// Check what tables exist
memla({ action: "schema" })

// Create a table for a new entity type
memla({ action: "create_table", table: "projects", description: "User projects", columns: [
  { name: "name", type: "text", not_null: true, unique: true },
  { name: "description", type: "text" },
  { name: "stack", type: "json" },
  { name: "status", type: "text" }
]})

// Store a fact
memla({ action: "upsert", table: "projects", data: { name: "loocl", status: "active" }, match_on: ["name"] })

// Link entities (graph)
memla({ action: "relate", from_table: "projects", from_id: 1, to_table: "people", to_id: 5, label: "owned_by" })

// Semantic search
memla({ action: "search", table: "decisions", text: "auth approach", limit: 5 })
\`\`\`

## Namespace

Your namespace is \`${namespace}\`. Each table you create is owned by you.
Use \`grant\` to share tables with other agents.

## Rules

- Always use \`upsert\` (not \`insert\`) for entities that may already exist
- Store decisions with \`reasoning\` column, not just the outcome
- After significant work, persist key facts before the session ends
- Prefer semantic search over exact filters for recall
`

const server = new Server(
  { name: 'memla', version: '0.1.0' },
  { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [TOOL_SCHEMA],
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== 'memla') {
    return { content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }], isError: true }
  }

  const args = (request.params.arguments ?? {}) as Record<string, unknown>

  try {
    const action = args.action as string
    let result: string

    switch (action) {
      case 'create_table': result = store.createTable(args); break
      case 'insert': result = store.insert(args); break
      case 'upsert': result = store.upsert(args); break
      case 'update': result = store.update(args); break
      case 'delete': result = store.delete(args); break
      case 'list': result = store.list(args); break
      case 'get': result = store.get(args); break
      case 'count': result = store.count(args); break
      case 'schema': result = store.schema(args); break
      case 'alter_table': result = store.alterTable(args); break
      case 'drop_table': result = store.dropTable(args); break
      case 'grant': result = store.grant(args); break
      case 'transfer': result = store.transfer(args); break
      case 'sql': result = store.sql(args); break
      case 'embed_row': result = await store.embedRow(args); break
      case 'search': result = await store.search(args); break
      case 'relate': result = store.relate(args); break
      case 'unrelate': result = store.unrelate(args); break
      case 'related': result = store.related(args); break
      case 'set_embed_columns': result = store.setEmbedColumns({ table: args.table, columns: args.embed_columns }); break
      default: result = `Unknown action: ${action}`
    }

    return { content: [{ type: 'text', text: result }] }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true,
    }
  }
})

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport()
await server.connect(transport)
