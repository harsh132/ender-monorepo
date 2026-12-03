/** The mock build (`bun run build:mock`): the sample wallet in place of the core. Set by the build. */
declare const __MOCK__: boolean;
/** The build's variables (`.env`), set by the build. */
declare const process: { env: Record<string, string | undefined> };
