import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
export class DataStore {
    db;
    namespace;
    mainNamespace;
    embeddingProvider;
    constructor(dbPath, namespace, mainNamespace = 'memla', embeddingProvider) {
        this.namespace = namespace;
        this.mainNamespace = mainNamespace;
        this.embeddingProvider = embeddingProvider;
        mkdirSync(dirname(dbPath), { recursive: true });
        this.db = new Database(dbPath);
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('foreign_keys = ON');
        this.initMeta();
    }
    initMeta() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS _tables (
        name TEXT PRIMARY KEY,
        namespace TEXT NOT NULL,
        owner TEXT NOT NULL,
        description TEXT DEFAULT '',
        schema_json TEXT NOT NULL,
        constraints_json TEXT DEFAULT '[]',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS _table_access (
        table_name TEXT NOT NULL REFERENCES _tables(name),
        namespace TEXT NOT NULL,
        access TEXT NOT NULL CHECK(access IN ('owner','read','write','none')),
        granted_by TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (table_name, namespace)
      );

      CREATE TABLE IF NOT EXISTS _embeddings (
        table_name TEXT NOT NULL,
        row_id INTEGER NOT NULL,
        column_name TEXT NOT NULL,
        embedding BLOB NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (table_name, row_id, column_name)
      );

      CREATE TABLE IF NOT EXISTS _relations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_table TEXT NOT NULL,
        from_id INTEGER NOT NULL,
        to_table TEXT NOT NULL,
        to_id INTEGER NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        data_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );
    `);
        this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_relations_from ON _relations (from_table, from_id);
      CREATE INDEX IF NOT EXISTS idx_relations_to ON _relations (to_table, to_id);
      CREATE INDEX IF NOT EXISTS idx_relations_label ON _relations (label);
    `);
    }
    hasAccess(tableName, required) {
        if (this.namespace === this.mainNamespace || this.namespace === 'user') {
            return true;
        }
        const accessRow = this.db
            .prepare('SELECT access FROM _table_access WHERE table_name = ? AND namespace = ?')
            .get(tableName, this.namespace);
        if (accessRow) {
            return this.satisfiesAccess(accessRow.access, required);
        }
        const ownerRow = this.db
            .prepare('SELECT owner FROM _tables WHERE name = ?')
            .get(tableName);
        if (!ownerRow) {
            return false;
        }
        if (ownerRow.owner === this.namespace) {
            return this.satisfiesAccess('owner', required);
        }
        return false;
    }
    visibleTables() {
        if (this.namespace === this.mainNamespace || this.namespace === 'user') {
            return this.db.prepare('SELECT * FROM _tables ORDER BY name').all();
        }
        return this.db
            .prepare(`
        SELECT t.*
        FROM _tables t
        LEFT JOIN _table_access a
          ON a.table_name = t.name
          AND a.namespace = ?
        WHERE
          COALESCE(
            a.access,
            CASE WHEN t.owner = ? THEN 'owner' ELSE 'none' END
          ) != 'none'
        ORDER BY t.name
      `)
            .all(this.namespace, this.namespace);
    }
    createTable(args) {
        const tableName = this.requiredString(args.table, 'table');
        this.validateIdentifier(tableName, 'table');
        const exists = this.db.prepare('SELECT 1 FROM _tables WHERE name = ?').get(tableName);
        if (exists) {
            throw new Error(`Table '${tableName}' already exists.`);
        }
        const rawColumns = Array.isArray(args.columns) ? args.columns : [];
        if (rawColumns.length === 0) {
            throw new Error('create_table requires non-empty columns array.');
        }
        const indexes = Array.isArray(args.indexes) ? args.indexes : [];
        const description = typeof args.description === 'string' ? args.description : '';
        const columns = rawColumns.map((col) => this.normalizeColumn(col));
        this.validateUniqueColumnNames(columns);
        const hasPrimaryKey = columns.some((c) => c.primary_key);
        const hasCreatedAt = columns.some((c) => c.name === 'created_at');
        const hasUpdatedAt = columns.some((c) => c.name === 'updated_at');
        const sqlColumns = [];
        if (!hasPrimaryKey) {
            sqlColumns.push('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
        }
        for (const col of columns) {
            sqlColumns.push(this.columnToSql(col));
        }
        if (!hasCreatedAt) {
            sqlColumns.push('"created_at" TEXT DEFAULT (datetime(\'now\'))');
        }
        if (!hasUpdatedAt) {
            sqlColumns.push('"updated_at" TEXT DEFAULT (datetime(\'now\'))');
        }
        this.db.exec(`CREATE TABLE IF NOT EXISTS "${tableName}" (${sqlColumns.join(', ')})`);
        for (const idx of indexes) {
            this.validateIndex(idx, columns, !hasPrimaryKey);
            const suffix = idx.columns.join('_');
            const idxName = `idx_${tableName}_${suffix}${idx.unique ? '_u' : ''}`;
            const colsSql = idx.columns.map((c) => `"${c}"`).join(', ');
            this.db.exec(`CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${idxName}" ON "${tableName}" (${colsSql})`);
        }
        this.db
            .prepare(`
        INSERT INTO _tables (name, namespace, owner, description, schema_json, constraints_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
            .run(tableName, this.namespace, this.namespace, description, JSON.stringify(columns), JSON.stringify(indexes));
        this.db
            .prepare(`
        INSERT INTO _table_access (table_name, namespace, access, granted_by)
        VALUES (?, ?, 'owner', ?)
      `)
            .run(tableName, this.namespace, this.namespace);
        return `Table '${tableName}' created with ${columns.length} columns.`;
    }
    insert(args) {
        const table = this.requiredString(args.table, 'table');
        const data = this.requiredObject(args.data, 'data');
        this.ensureAccessible(table, 'write');
        const schema = this.getSchema(table);
        const keys = Object.keys(data);
        if (keys.length === 0) {
            throw new Error('insert requires at least one field in data.');
        }
        const columnsSql = keys.map((k) => `"${k}"`).join(', ');
        const valuesSql = keys.map(() => '?').join(', ');
        const values = keys.map((k) => this.serializeForDb(data[k], schema.find((c) => c.name === k)));
        const result = this.db.prepare(`INSERT INTO "${table}" (${columnsSql}) VALUES (${valuesSql})`).run(...values);
        return `Inserted row #${Number(result.lastInsertRowid)} into '${table}'.`;
    }
    upsert(args) {
        const table = this.requiredString(args.table, 'table');
        const data = this.requiredObject(args.data, 'data');
        const matchOn = Array.isArray(args.match_on) ? args.match_on : [];
        if (matchOn.length === 0) {
            throw new Error('upsert requires non-empty match_on array.');
        }
        this.ensureAccessible(table, 'write');
        const schema = this.getSchema(table);
        const tx = this.db.transaction(() => {
            const whereSql = matchOn.map((col) => `"${col}" = ?`).join(' AND ');
            const whereVals = matchOn.map((col) => {
                if (!(col in data)) {
                    throw new Error(`upsert data is missing match_on column '${col}'.`);
                }
                return this.serializeForDb(data[col], schema.find((c) => c.name === col));
            });
            const existing = this.db
                .prepare(`SELECT id FROM "${table}" WHERE ${whereSql} LIMIT 1`)
                .get(...whereVals);
            if (existing) {
                const keys = Object.keys(data);
                const setSql = keys.map((k) => `"${k}" = ?`);
                setSql.push('"updated_at" = datetime(\'now\')');
                const vals = keys.map((k) => this.serializeForDb(data[k], schema.find((c) => c.name === k)));
                this.db.prepare(`UPDATE "${table}" SET ${setSql.join(', ')} WHERE id = ?`).run(...vals, existing.id);
                return `Updated row #${existing.id} in '${table}'.`;
            }
            const keys = Object.keys(data);
            const colSql = keys.map((k) => `"${k}"`).join(', ');
            const valSql = keys.map(() => '?').join(', ');
            const vals = keys.map((k) => this.serializeForDb(data[k], schema.find((c) => c.name === k)));
            const inserted = this.db.prepare(`INSERT INTO "${table}" (${colSql}) VALUES (${valSql})`).run(...vals);
            return `Inserted row #${Number(inserted.lastInsertRowid)} into '${table}'.`;
        });
        return tx();
    }
    update(args) {
        const table = this.requiredString(args.table, 'table');
        const data = this.requiredObject(args.data, 'data');
        this.ensureAccessible(table, 'write');
        const schema = this.getSchema(table);
        const setKeys = Object.keys(data);
        if (setKeys.length === 0) {
            throw new Error('update requires at least one field in data.');
        }
        const setSql = setKeys.map((k) => `"${k}" = ?`);
        setSql.push('"updated_at" = datetime(\'now\')');
        const params = setKeys.map((k) => this.serializeForDb(data[k], schema.find((c) => c.name === k)));
        const where = this.buildIdOrWhereClause(args.id, args.where);
        const sql = `UPDATE "${table}" SET ${setSql.join(', ')} WHERE ${where.conditions}`;
        const result = this.db.prepare(sql).run(...params, ...where.params);
        return `Updated ${result.changes} row(s) in '${table}'.`;
    }
    delete(args) {
        const table = this.requiredString(args.table, 'table');
        this.ensureAccessible(table, 'write');
        const where = this.buildIdOrWhereClause(args.id, args.where);
        const result = this.db.prepare(`DELETE FROM "${table}" WHERE ${where.conditions}`).run(...where.params);
        return `Deleted ${result.changes} row(s) from '${table}'.`;
    }
    list(args) {
        const table = this.requiredString(args.table, 'table');
        this.ensureAccessible(table, 'read');
        const where = this.buildWhereClause(args.where);
        const orderBy = this.buildOrderByClause(args.order_by);
        const rawLimit = typeof args.limit === 'number' ? Math.floor(args.limit) : 50;
        const limit = Math.max(1, Math.min(200, rawLimit || 50));
        const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0;
        const offset = Math.max(0, rawOffset);
        const rows = this.db
            .prepare(`SELECT * FROM "${table}" ${where.sql} ${orderBy} LIMIT ? OFFSET ?`)
            .all(...where.params, limit, offset);
        const schema = this.getSchema(table);
        const parsedRows = rows.map((r) => this.deserializeRow(r, schema));
        if (parsedRows.length === 0) {
            return `No rows in '${table}'.`;
        }
        return parsedRows
            .map((row) => {
            const rowId = typeof row.id === 'number' || typeof row.id === 'string' ? row.id : '?';
            const pairs = Object.entries(row).map(([k, v]) => `${k}=${this.formatValue(v)}`);
            return `Row #${rowId}: ${pairs.join(', ')}`;
        })
            .join('\n');
    }
    get(args) {
        const table = this.requiredString(args.table, 'table');
        const id = this.requiredNumber(args.id, 'id');
        this.ensureAccessible(table, 'read');
        const row = this.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id);
        if (!row) {
            return `Row #${id} not found in '${table}'.`;
        }
        const schema = this.getSchema(table);
        const parsed = this.deserializeRow(row, schema);
        const details = Object.entries(parsed)
            .map(([k, v]) => `  ${k}: ${this.formatValue(v)}`)
            .join('\n');
        return `Row #${id} in '${table}':\n${details}`;
    }
    count(args) {
        const table = this.requiredString(args.table, 'table');
        this.ensureAccessible(table, 'read');
        const where = this.buildWhereClause(args.where);
        const row = this.db.prepare(`SELECT COUNT(*) as count FROM "${table}" ${where.sql}`).get(...where.params);
        return `${row.count} rows in '${table}'${where.params.length > 0 ? ' matching filter.' : '.'}`;
    }
    schema(args) {
        const table = typeof args.table === 'string' ? args.table : undefined;
        if (!table) {
            const visible = this.visibleTables();
            const lines = [`Tables accessible to namespace '${this.namespace}':`];
            for (const row of visible) {
                const countRow = this.db.prepare(`SELECT COUNT(*) as count FROM "${row.name}"`).get();
                lines.push(`- ${row.name}: ${row.description || ''} (${countRow.count} rows, owner: ${row.owner}, created: ${row.created_at})`);
            }
            if (visible.length === 0) {
                lines.push('- none');
            }
            return lines.join('\n');
        }
        this.ensureAccessible(table, 'read');
        const meta = this.getTableMeta(table);
        if (!meta) {
            throw new Error(`Table '${table}' not found. Use action=schema to see available tables.`);
        }
        const cols = this.getSchema(table);
        const indexes = this.getIndexes(table);
        const countRow = this.db.prepare(`SELECT COUNT(*) as count FROM "${table}"`).get();
        const pragmaCols = this.db.prepare(`PRAGMA table_info("${table}")`).all();
        const userColNames = new Set(cols.map((c) => c.name));
        const colLines = pragmaCols.map((col) => {
            const userCol = cols.find((c) => c.name === col.name);
            const flags = [col.type];
            if (col.pk)
                flags.push('PRIMARY KEY');
            if (col.notnull && !col.pk)
                flags.push('NOT NULL');
            if (userCol?.unique)
                flags.push('UNIQUE');
            if (col.dflt_value !== null)
                flags.push(`DEFAULT ${col.dflt_value}`);
            if (userCol?.references)
                flags.push(`REFERENCES ${userCol.references}`);
            if (!userColNames.has(col.name))
                flags.push('auto');
            return `  - ${col.name} (${flags.join(', ')})`;
        });
        const idxLines = indexes.length
            ? indexes.map((idx) => `  - (${idx.columns.join(', ')})${idx.unique ? ' UNIQUE' : ''}`)
            : ['  - none'];
        return [
            `Table '${table}':`,
            `  Description: ${meta.description || ''}`,
            `  Owner: ${meta.owner}`,
            '  Columns:',
            ...colLines,
            '  Indexes:',
            ...idxLines,
            `  Rows: ${countRow.count}`,
        ].join('\n');
    }
    alterTable(args) {
        const table = this.requiredString(args.table, 'table');
        this.ensureAccessible(table, 'owner');
        const addColumns = Array.isArray(args.add_columns) ? args.add_columns : [];
        if (addColumns.length === 0) {
            throw new Error('alter_table requires non-empty add_columns array.');
        }
        const current = this.getSchema(table);
        const currentNames = new Set(current.map((c) => c.name));
        for (const raw of addColumns) {
            const col = this.normalizeColumn(raw);
            if (col.primary_key) {
                throw new Error('Cannot add PRIMARY KEY columns via alter_table.');
            }
            if (currentNames.has(col.name)) {
                throw new Error(`Column '${col.name}' already exists in '${table}'.`);
            }
            this.db.exec(`ALTER TABLE "${table}" ADD COLUMN ${this.columnToSql(col)}`);
            current.push(col);
            currentNames.add(col.name);
        }
        this.db
            .prepare(`
        UPDATE _tables
        SET schema_json = ?, updated_at = datetime('now')
        WHERE name = ?
      `)
            .run(JSON.stringify(current), table);
        return `Added ${addColumns.length} column(s) to '${table}'.`;
    }
    dropTable(args) {
        const table = this.requiredString(args.table, 'table');
        this.ensureAccessible(table, 'owner');
        this.db.exec(`DROP TABLE IF EXISTS "${table}"`);
        this.db.prepare('DELETE FROM _table_access WHERE table_name = ?').run(table);
        this.db.prepare('DELETE FROM _tables WHERE name = ?').run(table);
        return `Table '${table}' dropped.`;
    }
    grant(args) {
        const table = this.requiredString(args.table, 'table');
        const targetNamespace = this.requiredString(args.namespace, 'namespace');
        const access = this.requiredString(args.access, 'access');
        if (!['read', 'write', 'none'].includes(access)) {
            throw new Error("access must be one of: 'read', 'write', 'none'.");
        }
        this.ensureAccessible(table, 'owner');
        this.db
            .prepare(`
        INSERT OR REPLACE INTO _table_access (table_name, namespace, access, granted_by)
        VALUES (?, ?, ?, ?)
      `)
            .run(table, targetNamespace, access, this.namespace);
        return `Granted '${access}' access to '${targetNamespace}' on table '${table}'.`;
    }
    transfer(args) {
        const table = this.requiredString(args.table, 'table');
        const newOwner = this.requiredString(args.new_owner, 'new_owner');
        this.ensureAccessible(table, 'owner');
        this.db
            .prepare(`
        UPDATE _tables
        SET owner = ?, updated_at = datetime('now')
        WHERE name = ?
      `)
            .run(newOwner, table);
        this.db
            .prepare(`
        UPDATE _table_access
        SET access = 'write'
        WHERE table_name = ? AND namespace = ?
      `)
            .run(table, this.namespace);
        this.db
            .prepare(`
        INSERT OR REPLACE INTO _table_access (table_name, namespace, access, granted_by)
        VALUES (?, ?, 'owner', ?)
      `)
            .run(table, newOwner, this.namespace);
        return `Ownership of '${table}' transferred to '${newOwner}'.`;
    }
    sql(args) {
        const query = this.requiredString(args.query, 'query').trim();
        if (!/^select\b/i.test(query)) {
            return 'Only SELECT queries are allowed in sql action.';
        }
        const rows = this.db.prepare(query).all();
        if (rows.length === 0) {
            return 'No results.';
        }
        return rows
            .map((row, index) => {
            const pairs = Object.entries(row).map(([k, v]) => `${k}=${this.formatValue(v)}`);
            return `Row ${index + 1}: ${pairs.join(', ')}`;
        })
            .join('\n');
    }
    // ── Vector embeddings ──────────────────────────────────────────────────────
    async embedRow(args) {
        if (!this.embeddingProvider) {
            return 'Error: embed_row requires an embedding provider (Ollama must be running).';
        }
        const table = this.requiredString(args.table, 'table');
        const id = this.requiredNumber(args.id, 'id');
        const column = typeof args.column === 'string' ? args.column : 'content';
        this.ensureAccessible(table, 'write');
        let text;
        if (typeof args.text === 'string' && args.text.trim()) {
            text = args.text.trim();
        }
        else {
            const row = this.db.prepare(`SELECT "${column}" FROM "${table}" WHERE id = ?`).get(id);
            if (!row)
                return `Row #${id} not found in '${table}'.`;
            text = String(row[column] ?? '').trim();
        }
        if (!text)
            return 'Error: empty text — nothing to embed.';
        const nums = await this.embeddingProvider.embed(text);
        const buf = Buffer.from(new Float32Array(nums).buffer);
        this.db.prepare(`
      INSERT OR REPLACE INTO _embeddings (table_name, row_id, column_name, embedding)
      VALUES (?, ?, ?, ?)
    `).run(table, id, column, buf);
        return `Embedding stored for '${table}'#${id}.${column} (${nums.length} dims).`;
    }
    async search(args) {
        if (!this.embeddingProvider) {
            return 'Error: search requires an embedding provider (Ollama must be running).';
        }
        const table = this.requiredString(args.table, 'table');
        const query = this.requiredString(args.query, 'query');
        const column = typeof args.column === 'string' ? args.column : 'content';
        const rawLimit = typeof args.limit === 'number' ? Math.floor(args.limit) : 5;
        const limit = Math.max(1, Math.min(20, rawLimit));
        const minScore = typeof args.min_score === 'number' ? args.min_score : 0;
        this.ensureAccessible(table, 'read');
        const queryNums = await this.embeddingProvider.embed(query);
        const queryVec = new Float32Array(queryNums);
        const rows = this.db.prepare('SELECT row_id, embedding FROM _embeddings WHERE table_name = ? AND column_name = ?').all(table, column);
        if (rows.length === 0) {
            return `No embeddings found for '${table}.${column}'. Use action=embed_row first.`;
        }
        const scored = rows
            .map(row => {
            const vec = new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
            return { row_id: row.row_id, score: this.cosineSimilarity(queryVec, vec) };
        })
            .filter(s => s.score >= minScore)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        if (scored.length === 0)
            return `No results above score ${minScore}.`;
        const schema = this.getSchema(table);
        const lines = [`Top ${scored.length} results for "${query}" in '${table}.${column}':`];
        for (const { row_id, score } of scored) {
            const row = this.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(row_id);
            if (!row)
                continue;
            const parsed = this.deserializeRow(row, schema);
            const pairs = Object.entries(parsed).map(([k, v]) => `${k}=${this.formatValue(v)}`).join(', ');
            lines.push(`  [${(score * 100).toFixed(1)}%] #${row_id}: ${pairs}`);
        }
        return lines.join('\n');
    }
    // ── Graph relations ────────────────────────────────────────────────────────
    relate(args) {
        const fromTable = this.requiredString(args.from_table, 'from_table');
        const fromId = this.requiredNumber(args.from_id, 'from_id');
        const toTable = this.requiredString(args.to_table, 'to_table');
        const toId = this.requiredNumber(args.to_id, 'to_id');
        const label = typeof args.label === 'string' ? args.label.trim() : '';
        const data = args.rel_data && typeof args.rel_data === 'object' && !Array.isArray(args.rel_data) ? args.rel_data : {};
        this.ensureAccessible(fromTable, 'write');
        const toMeta = this.getTableMeta(toTable);
        if (!toMeta)
            throw new Error(`Table '${toTable}' not found.`);
        if (!this.hasAccess(toTable, 'read'))
            throw new Error(`Access denied: cannot read '${toTable}'.`);
        const result = this.db.prepare(`
      INSERT INTO _relations (from_table, from_id, to_table, to_id, label, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(fromTable, fromId, toTable, toId, label, JSON.stringify(data));
        return `Relation #${Number(result.lastInsertRowid)}: ${fromTable}#${fromId} -[${label || 'related'}]-> ${toTable}#${toId}`;
    }
    unrelate(args) {
        const id = this.requiredNumber(args.id, 'id');
        const rel = this.db.prepare('SELECT * FROM _relations WHERE id = ?').get(id);
        if (!rel)
            return `Relation #${id} not found.`;
        this.ensureAccessible(rel.from_table, 'write');
        this.db.prepare('DELETE FROM _relations WHERE id = ?').run(id);
        return `Relation #${id} deleted.`;
    }
    related(args) {
        const table = this.requiredString(args.table, 'table');
        const id = this.requiredNumber(args.id, 'id');
        const label = typeof args.label === 'string' ? args.label : undefined;
        const direction = typeof args.direction === 'string' ? args.direction : 'both';
        this.ensureAccessible(table, 'read');
        const labelFilter = label ? ' AND label = ?' : '';
        const outRels = direction !== 'in'
            ? this.db.prepare(`SELECT id, to_table, to_id, label, data_json FROM _relations WHERE from_table = ? AND from_id = ?${labelFilter} ORDER BY created_at DESC`)
                .all(table, id, ...(label ? [label] : []))
            : [];
        const inRels = direction !== 'out'
            ? this.db.prepare(`SELECT id, from_table, from_id, label, data_json FROM _relations WHERE to_table = ? AND to_id = ?${labelFilter} ORDER BY created_at DESC`)
                .all(table, id, ...(label ? [label] : []))
            : [];
        if (outRels.length === 0 && inRels.length === 0) {
            return `No relations for ${table}#${id}${label ? ` with label '${label}'` : ''}.`;
        }
        const lines = [`Relations for ${table}#${id}:`];
        for (const r of outRels) {
            lines.push(`  -> ${r.to_table}#${r.to_id} [${r.label || 'related'}] (relation #${r.id})`);
        }
        for (const r of inRels) {
            lines.push(`  <- ${r.from_table}#${r.from_id} [${r.label || 'related'}] (relation #${r.id})`);
        }
        return lines.join('\n');
    }
    close() {
        this.db.close();
    }
    cosineSimilarity(a, b) {
        const len = Math.min(a.length, b.length);
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < len; i++) {
            dot += a[i] * b[i];
            normA += a[i] * a[i];
            normB += b[i] * b[i];
        }
        const denom = Math.sqrt(normA) * Math.sqrt(normB);
        return denom === 0 ? 0 : dot / denom;
    }
    satisfiesAccess(current, required) {
        if (current === 'none')
            return false;
        if (required === 'read')
            return current === 'read' || current === 'write' || current === 'owner';
        if (required === 'write')
            return current === 'write' || current === 'owner';
        return current === 'owner';
    }
    getTableMeta(table) {
        return this.db.prepare('SELECT * FROM _tables WHERE name = ?').get(table);
    }
    ensureAccessible(table, required) {
        const meta = this.getTableMeta(table);
        if (!meta) {
            throw new Error(`Table '${table}' not found. Use action=schema to see available tables.`);
        }
        if (!this.hasAccess(table, 'read')) {
            throw new Error(`Table '${table}' not found. Use action=schema to see available tables.`);
        }
        if (!this.hasAccess(table, required)) {
            throw new Error(`Access denied: namespace '${this.namespace}' needs ${required} access on table '${table}'.`);
        }
    }
    getSchema(table) {
        const meta = this.getTableMeta(table);
        if (!meta)
            return [];
        try {
            const parsed = JSON.parse(meta.schema_json);
            return Array.isArray(parsed) ? parsed : [];
        }
        catch {
            return [];
        }
    }
    getIndexes(table) {
        const meta = this.getTableMeta(table);
        if (!meta)
            return [];
        try {
            const parsed = JSON.parse(meta.constraints_json);
            return Array.isArray(parsed) ? parsed : [];
        }
        catch {
            return [];
        }
    }
    buildIdOrWhereClause(idValue, whereValue) {
        if (typeof idValue === 'number' && Number.isFinite(idValue)) {
            return { conditions: 'id = ?', params: [idValue] };
        }
        const where = this.requiredObject(whereValue, 'where');
        const built = this.buildWhereClause(where, true);
        return { conditions: built.conditions, params: built.params };
    }
    buildWhereClause(whereValue, required = false) {
        if (whereValue === undefined || whereValue === null) {
            if (required)
                throw new Error('Either id or where must be provided.');
            return { conditions: '', sql: '', params: [] };
        }
        const where = this.requiredObject(whereValue, 'where');
        const entries = Object.entries(where);
        if (entries.length === 0) {
            if (required)
                throw new Error('where must include at least one field.');
            return { conditions: '', sql: '', params: [] };
        }
        const clauses = [];
        const params = [];
        for (const [key, value] of entries) {
            this.validateIdentifier(key, 'column');
            clauses.push(`"${key}" = ?`);
            params.push(value);
        }
        const conditions = clauses.join(' AND ');
        return { conditions, sql: `WHERE ${conditions}`, params };
    }
    buildOrderByClause(orderByValue) {
        if (typeof orderByValue !== 'string' || orderByValue.trim().length === 0)
            return '';
        const trimmed = orderByValue.trim();
        const desc = trimmed.startsWith('-');
        const col = desc ? trimmed.slice(1) : trimmed;
        this.validateIdentifier(col, 'column');
        return `ORDER BY "${col}" ${desc ? 'DESC' : 'ASC'}`;
    }
    normalizeColumn(col) {
        if (!col || typeof col !== 'object')
            throw new Error('Column definitions must be objects.');
        const normalized = {
            name: this.requiredString(col.name, 'column.name'),
            type: col.type,
            not_null: Boolean(col.not_null),
            unique: Boolean(col.unique),
            primary_key: Boolean(col.primary_key),
        };
        this.validateIdentifier(normalized.name, 'column');
        if (!['text', 'integer', 'real', 'boolean', 'datetime', 'json'].includes(col.type)) {
            throw new Error(`Unsupported column type '${String(col.type)}' for '${normalized.name}'.`);
        }
        if (col.default !== undefined)
            normalized.default = col.default;
        if (col.references !== undefined)
            normalized.references = String(col.references);
        return normalized;
    }
    validateIndex(index, columns, hasAutoId) {
        if (!Array.isArray(index.columns) || index.columns.length === 0) {
            throw new Error('Each index must define non-empty columns array.');
        }
        const available = new Set(columns.map((c) => c.name));
        if (hasAutoId)
            available.add('id');
        for (const col of index.columns) {
            this.validateIdentifier(col, 'index column');
            if (!available.has(col))
                throw new Error(`Index references unknown column '${col}'.`);
        }
    }
    validateUniqueColumnNames(columns) {
        const seen = new Set();
        for (const col of columns) {
            if (seen.has(col.name))
                throw new Error(`Duplicate column name '${col.name}'.`);
            seen.add(col.name);
        }
    }
    validateIdentifier(value, kind) {
        if (!IDENTIFIER_RE.test(value)) {
            throw new Error(`Invalid ${kind} name '${value}'. Must match ${IDENTIFIER_RE.toString()}.`);
        }
    }
    sqliteType(type) {
        switch (type) {
            case 'text': return 'TEXT';
            case 'integer': return 'INTEGER';
            case 'real': return 'REAL';
            case 'boolean': return 'INTEGER';
            case 'datetime': return 'TEXT';
            case 'json': return 'TEXT';
            default: return 'TEXT';
        }
    }
    columnToSql(col) {
        const parts = [`"${col.name}" ${this.sqliteType(col.type)}`];
        if (col.primary_key)
            parts.push('PRIMARY KEY');
        if (col.not_null)
            parts.push('NOT NULL');
        if (col.unique)
            parts.push('UNIQUE');
        if (col.default !== undefined)
            parts.push(`DEFAULT ${this.sqlLiteral(col.default, col.type)}`);
        if (col.references)
            parts.push(`REFERENCES ${col.references}`);
        return parts.join(' ');
    }
    sqlLiteral(value, type) {
        if (typeof value === 'number')
            return String(value);
        if (typeof value === 'boolean')
            return value ? '1' : '0';
        if (type === 'boolean')
            return value === 'true' ? '1' : value === 'false' ? '0' : `'${String(value).replace(/'/g, "''")}'`;
        return `'${String(value).replace(/'/g, "''")}'`;
    }
    serializeForDb(value, col) {
        if (!col)
            return value;
        if (value === undefined)
            return null;
        if (col.type === 'json')
            return value === null ? null : JSON.stringify(value);
        if (col.type === 'boolean')
            return value ? 1 : 0;
        return value;
    }
    deserializeRow(row, schema) {
        const defs = new Map(schema.map((c) => [c.name, c]));
        const result = { ...row };
        for (const [key, raw] of Object.entries(result)) {
            const col = defs.get(key);
            if (!col)
                continue;
            if (col.type === 'boolean') {
                result[key] = raw === 1 || raw === '1';
            }
            else if (col.type === 'json' && typeof raw === 'string') {
                try {
                    result[key] = JSON.parse(raw);
                }
                catch {
                    result[key] = raw;
                }
            }
        }
        return result;
    }
    formatValue(value) {
        if (value === null || value === undefined)
            return 'null';
        if (typeof value === 'string')
            return JSON.stringify(value);
        if (typeof value === 'object')
            return JSON.stringify(value);
        return String(value);
    }
    requiredString(value, name) {
        if (typeof value !== 'string' || value.trim().length === 0) {
            throw new Error(`${name} must be a non-empty string.`);
        }
        return value.trim();
    }
    requiredObject(value, name) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(`${name} must be an object.`);
        }
        return value;
    }
    requiredNumber(value, name) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new Error(`${name} must be a finite number.`);
        }
        return value;
    }
}
//# sourceMappingURL=store.js.map