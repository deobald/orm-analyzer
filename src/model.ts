export type Dialect = "postgres" | "mysql" | "mssql";

export type Source = { path: string; source: string };

export type Location = { path: string; line: number; column: number };

export type Finding = Location & { rule: string; table: string; message: string };

export type Gap = Location & { reason: string };

export type Query = Location & {
  table: string;
  dynamicSchema: boolean;
  projections: string[];
  writes: string[];
  operation: string;
  columns: string[];
  joins: string[];
  lookups: { table: string; column: string }[];
  methods: string[];
  distinct?: string;
  order?: string;
  incomplete: boolean;
  bounded: boolean;
  wildcard: boolean;
  inLoop: boolean;
  transaction: boolean;
  scope: number;
  filtered: boolean;
};

export type Options = { dialect: Dialect; clients?: string[]; bindings?: ReadonlyMap<string, string>; schema?: Schema };

export function issue(location: Location, table: string, rule: string, message: string): Finding {
  const { path, line, column } = location;
  return { path, line, column, table, rule, message };
}

export type Index = { name: string; columns: string[]; unique?: boolean; partial?: boolean };

export type Schema = { tables: Record<string, { columns: string[]; indexes: Index[] }> };
