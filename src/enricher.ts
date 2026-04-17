/**
 * memla Enricher
 *
 * Scans tables that have embed_columns configured and generates missing embeddings.
 * Designed to run on a schedule (e.g. daily cron).
 */

import { DataStore, type EmbeddingProvider } from './store.js'

export interface EnrichStats {
  tables: number
  embedded: number
  skipped: number
  errors: number
  durationMs: number
}

export class Enricher {
  constructor(
    private store: DataStore,
    private provider: EmbeddingProvider,
    private log: (msg: string) => void = (msg) => process.stderr.write(`[memla-enricher] ${msg}\n`),
  ) {}

  async run(): Promise<EnrichStats> {
    const start = Date.now()
    const stats: EnrichStats = { tables: 0, embedded: 0, skipped: 0, errors: 0, durationMs: 0 }

    const tables = this.store.getTablesWithEmbedColumns()
    stats.tables = tables.length

    if (tables.length === 0) {
      this.log('No tables with auto-embed configured. Use action=set_embed_columns to enable.')
      stats.durationMs = Date.now() - start
      return stats
    }

    for (const { name, embedColumns } of tables) {
      this.log(`Processing table '${name}' (columns: ${embedColumns.join(', ')})`)

      for (const column of embedColumns) {
        let rowIds: number[]
        try {
          rowIds = this.store.getRowsWithoutEmbeddings(name, column)
        } catch (err) {
          this.log(`  Error fetching rows for '${name}.${column}': ${err instanceof Error ? err.message : String(err)}`)
          stats.errors++
          continue
        }

        if (rowIds.length === 0) {
          this.log(`  '${name}.${column}': all rows already embedded.`)
          continue
        }

        this.log(`  '${name}.${column}': embedding ${rowIds.length} rows...`)

        for (const id of rowIds) {
          try {
            const result = await this.store.embedRow({ table: name, id, column })
            if (result.startsWith('Error')) {
              this.log(`  Row #${id}: ${result}`)
              stats.skipped++
            } else {
              stats.embedded++
            }
          } catch (err) {
            this.log(`  Row #${id} error: ${err instanceof Error ? err.message : String(err)}`)
            stats.errors++
          }
        }

        this.log(`  '${name}.${column}': done.`)
      }
    }

    stats.durationMs = Date.now() - start
    this.log(`Enrichment complete: ${stats.embedded} embedded, ${stats.skipped} skipped, ${stats.errors} errors (${stats.durationMs}ms)`)
    return stats
  }
}
