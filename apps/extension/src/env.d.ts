/** The mock build (`bun run build:mock`): the sample wallet in place of the core. Set by the build. */
declare const __MOCK__: boolean;
/** The web build (`--web`): the wallet in a page of a site, with the core in the same page. Set by the build. */
declare const __WEB__: boolean;
/** The wallet's version (the manifest's). Set by the build. */
declare const __VERSION__: string;
/** The build's variables (`.env`), set by the build. */
declare const process: { env: Record<string, string | undefined> };
