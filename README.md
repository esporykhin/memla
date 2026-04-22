# memla

**Open-source memory layer for AI agents.** Persistent, structured SQLite storage with vector search and graph relations — exposed as an MCP (Model Context Protocol) tool.

```
npm install -g memla
```

---

## What it is

Agents forget everything between sessions. memla fixes that.

It gives your agent a local SQLite database it fully controls: create tables on the fly, store structured data, run semantic search, and link records in a graph. All through a single `memla` MCP tool.

## Architecture

```
Agent (Claude, Cursor, any MCP client)
        │
        ▼
   memla MCP tool  ←→  SQLite (~/.memla/memla.db)
        │
   optional daemon  →  background embedding enrichment
```

- **MCP server** (`memla`) — stdio transport, one unified tool with 20+ actions
- **DataStore** — typed SQLite wrapper with namespacing, access control, vector embeddings, and graph edges
- **Daemon** (`memla-daemon`) — background process that auto-embeds new rows on a schedule
- **Embeddings** — OpenRouter, OpenAI, or Ollama (local)

## Features

| Feature | Description |
|---|---|
| Dynamic schema | Create any tables at runtime |
| CRUD | insert, upsert, update, delete, list, get, count |
| Raw SQL | Run complex SELECT queries (JOINs, aggregations) |
| Vector search | Semantic similarity search via embeddings |
| Graph relations | Directed labeled edges between any rows |
| Namespaces | Each agent has its own namespace, tables can be shared via `grant` |
| Auto-embed | Daemon enriches new rows in background |

## Quick start

### 1. Install

```bash
npm install -g memla
```

### 2. Add to your MCP client

**Claude Desktop** (`~/.claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "memla": {
      "command": "memla",
      "args": [],
      "env": {
        "MEMLA_NAMESPACE": "claude",
        "MEMLA_OPENROUTER_KEY": "your-openrouter-key"
      }
    }
  }
}
```

**Claude Code** (`.claude/settings.json`):

```json
{
  "mcpServers": {
    "memla": {
      "command": "memla",
      "args": [],
      "env": {
        "MEMLA_NAMESPACE": "claude-code",
        "MEMLA_OPENROUTER_KEY": "your-openrouter-key"
      }
    }
  }
}
```

That's it. Your agent now has persistent memory with semantic search.

### 3. Embedding providers

Vector search requires an embedding provider. Set one of:

| Provider | Env var | Default model | Cost |
|---|---|---|---|
| OpenRouter (recommended) | `MEMLA_OPENROUTER_KEY` | `openai/text-embedding-3-small` | $0.02/1M tokens |
| OpenAI | `MEMLA_OPENAI_KEY` | `text-embedding-3-small` | $0.02/1M tokens |
| Ollama (local) | `MEMLA_OLLAMA=http://localhost:11434` | `nomic-embed-text` | free |

Override the model with `MEMLA_EMBED_MODEL`.

CRUD operations (insert, list, get, etc.) work without any embedding provider. Semantic search requires one.

### 4. Optional: background embedding daemon

To auto-embed new rows as they're inserted, run the daemon alongside your agent:

```bash
MEMLA_OPENROUTER_KEY=your-key memla-daemon
```

Then configure which columns to auto-embed:

```
memla({ action: "set_embed_columns", table: "notes", embed_columns: ["content"] })
```

## Usage

The agent interacts with memla via a single `memla` tool call. Here are common patterns:

```javascript
// Discover existing memory
memla({ action: "schema" })

// Create a table
memla({ action: "create_table", table: "projects", description: "User projects", columns: [
  { name: "name", type: "text", not_null: true, unique: true },
  { name: "description", type: "text" },
  { name: "stack", type: "json" },
  { name: "status", type: "text" }
]})

// Store a fact (safe to call repeatedly)
memla({ action: "upsert", table: "projects",
  data: { name: "myapp", status: "active", stack: ["Next.js", "Prisma"] },
  match_on: ["name"]
})

// Query
memla({ action: "list", table: "projects", where: { status: "active" } })

// Link entities
memla({ action: "relate", from_table: "projects", from_id: 1,
  to_table: "people", to_id: 5, label: "owned_by" })

// Semantic search (requires daemon + Ollama)
memla({ action: "search", table: "notes", text: "authentication decisions", limit: 5 })

// Raw SQL for complex queries
memla({ action: "sql", query: "SELECT p.name, count(t.id) as tasks FROM projects p LEFT JOIN tasks t ON t.project_id = p.id GROUP BY p.id" })
```

## Actions reference

| Action | Description |
|---|---|
| `schema` | List all tables and their structure |
| `create_table` | Create a table with custom columns and indexes |
| `alter_table` | Add columns to existing table |
| `drop_table` | Delete a table (owner only) |
| `insert` | Add a row |
| `upsert` | Insert or update based on match columns |
| `update` | Update rows by id or filter |
| `delete` | Delete rows by id or filter |
| `list` | Query rows with filters, sorting, pagination |
| `get` | Fetch a single row by id |
| `count` | Count rows with optional filter |
| `sql` | Run a raw SELECT query |
| `embed_row` | Generate and store embedding for a row |
| `search` | Semantic similarity search |
| `set_embed_columns` | Configure columns for auto-embedding |
| `relate` | Create a directed graph relation between rows |
| `unrelate` | Delete a relation |
| `related` | Get all relations for a row |
| `grant` | Share table access with another namespace |
| `transfer` | Transfer table ownership |

## Configuration

| Env var | Default | Description |
|---|---|---|
| `MEMLA_DB` | `~/.memla/memla.db` | Path to SQLite file |
| `MEMLA_NAMESPACE` | `memla` | Agent namespace |
| `MEMLA_OPENROUTER_KEY` | — | OpenRouter API key (for embeddings) |
| `MEMLA_OPENAI_KEY` | — | OpenAI API key (for embeddings) |
| `MEMLA_OLLAMA` | — | Ollama base URL (e.g. `http://localhost:11434`) |
| `MEMLA_EMBED_MODEL` | provider default | Override embedding model |
| `MEMLA_INTERVAL_H` | `24` | Daemon enrichment interval (hours) |

CLI flags override env vars: `--db`, `--namespace`, `--interval-hours`.

## Namespaces and access control

Every table has an owner (the namespace that created it). Tables are private by default.

```javascript
// Share read access with another agent
memla({ action: "grant", table: "projects", namespace: "other-agent", access: "read" })

// Revoke access
memla({ action: "grant", table: "projects", namespace: "other-agent", access: "none" })

// Transfer ownership
memla({ action: "transfer", table: "projects", new_owner: "other-agent" })
```

## Building from source

```bash
git clone https://github.com/esporykhin/memla
cd memla
npm install
npm run build
```

## Requirements

- Node.js 18+
- Embedding provider (optional, for semantic search): OpenRouter / OpenAI API key, or local Ollama

## Migrating from 0.1.0

- Embeddings are now provider-agnostic; `MEMLA_OLLAMA` no longer defaults to `http://localhost:11434` — set it explicitly if you use Ollama, or switch to `MEMLA_OPENROUTER_KEY` / `MEMLA_OPENAI_KEY`.
- `search` now reads the query from `text` (not `query`); `query` is reserved for the raw `sql` action.

## License

MIT
