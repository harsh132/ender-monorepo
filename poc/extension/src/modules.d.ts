declare module '@journeyapps/wa-sqlite/dist/mc-wa-sqlite.mjs' {
  const factory: (options?: { locateFile?: (file: string) => string }) => Promise<unknown>;
  export default factory;
}

declare module '@journeyapps/wa-sqlite/src/examples/AccessHandlePoolVFS.js' {
  export class AccessHandlePoolVFS {
    static create(name: string, module: unknown): Promise<SQLiteVFS>;
  }
}

declare const process: { env: Record<string, string | undefined> };
