export interface EmbeddingProvider {
    embed(text: string): Promise<number[]>;
}
export interface ColumnDef {
    name: string;
    type: 'text' | 'integer' | 'real' | 'boolean' | 'datetime' | 'json';
    not_null?: boolean;
    unique?: boolean;
    default?: string | number | boolean;
    primary_key?: boolean;
    references?: string;
}
export interface IndexDef {
    columns: string[];
    unique?: boolean;
}
type RequiredAccess = 'read' | 'write' | 'owner';
type TableMetaRow = {
    name: string;
    namespace: string;
    owner: string;
    description: string;
    schema_json: string;
    constraints_json: string;
    created_at: string;
    updated_at: string;
};
export declare class DataStore {
    private db;
    private namespace;
    private mainNamespace;
    private embeddingProvider?;
    constructor(dbPath: string, namespace: string, mainNamespace?: string, embeddingProvider?: EmbeddingProvider);
    private initMeta;
    hasAccess(tableName: string, required: RequiredAccess): boolean;
    visibleTables(): TableMetaRow[];
    createTable(args: Record<string, unknown>): string;
    insert(args: Record<string, unknown>): string;
    upsert(args: Record<string, unknown>): string;
    update(args: Record<string, unknown>): string;
    delete(args: Record<string, unknown>): string;
    list(args: Record<string, unknown>): string;
    get(args: Record<string, unknown>): string;
    count(args: Record<string, unknown>): string;
    schema(args: Record<string, unknown>): string;
    alterTable(args: Record<string, unknown>): string;
    dropTable(args: Record<string, unknown>): string;
    grant(args: Record<string, unknown>): string;
    transfer(args: Record<string, unknown>): string;
    sql(args: Record<string, unknown>): string;
    embedRow(args: Record<string, unknown>): Promise<string>;
    search(args: Record<string, unknown>): Promise<string>;
    relate(args: Record<string, unknown>): string;
    unrelate(args: Record<string, unknown>): string;
    related(args: Record<string, unknown>): string;
    close(): void;
    private cosineSimilarity;
    private satisfiesAccess;
    private getTableMeta;
    private ensureAccessible;
    private getSchema;
    private getIndexes;
    private buildIdOrWhereClause;
    private buildWhereClause;
    private buildOrderByClause;
    private normalizeColumn;
    private validateIndex;
    private validateUniqueColumnNames;
    private validateIdentifier;
    private sqliteType;
    private columnToSql;
    private sqlLiteral;
    private serializeForDb;
    private deserializeRow;
    private formatValue;
    private requiredString;
    private requiredObject;
    private requiredNumber;
}
export {};
//# sourceMappingURL=store.d.ts.map