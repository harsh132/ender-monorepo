// Copies one version of Ender's registry (https://github.com/ender-money/registry) into the wallet:
//   bun scripts/registry.mjs <commit>
// The tokens, the groups and the names of the dapps go to src/registry/registry.json, and the icons of
// the tokens and the groups to src/ui/art/registry/.
// It reads the files of that commit and runs none of its code. Look at the diff before you commit it.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'https://github.com/ender-money/registry';
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const commit = process.argv[2] ?? '';
// A branch or a short hash can name another version tomorrow.
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Give the full hash of a commit of the registry (40 characters).');

const source = mkdtempSync(join(tmpdir(), 'ender-registry-'));
try {
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', REPO, commit);
  git('checkout', '--quiet', 'FETCH_HEAD');

  const data = join(source, 'data');
  const json = (...path) => JSON.parse(readFileSync(join(data, ...path), 'utf8'));
  const idsIn = (...path) => readdirSync(join(data, ...path)).filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json')).sort();
  const must = (ok, problem) => { if (!ok) throw new Error(problem); };
  const art = join(app, 'src', 'ui', 'art', 'registry');
  const icons = [];
  /** The icon beside a file, by the path that the pages load it from. The pages show it in an `<img>`, which runs no script and loads nothing. */
  const iconOf = (...path) => {
    const file = `${join(...path)}.svg`;
    if (!existsSync(join(data, file))) return undefined;
    icons.push(file);
    return `art/registry/${file}`;
  };

  const groups = Object.fromEntries(idsIn('groups').map((id) => {
    const { name, symbol, description, about } = json('groups', `${id}.json`);
    const icon = iconOf('groups', id);
    must(name && symbol && description && about && icon, `The group ${id} is not complete.`);
    return [id, { name, symbol, description, about, icon }];
  }));
  const tokens = {};
  for (const network of idsIn('networks')) {
    const { chainId, testnet } = json('networks', `${network}.json`);
    must(Number.isSafeInteger(chainId) && !tokens[chainId], `The chain ID of ${network} is not one of its own.`);
    if (!existsSync(join(data, 'tokens', network))) continue;
    tokens[chainId] = Object.fromEntries(idsIn('tokens', network).map((address) => {
      const at = `${network}/${address}`;
      must(address === 'native' || /^0x[0-9a-f]{40}$/.test(address), `${at} is not an address in lower case.`);
      const { symbol, name, decimals, kind, by, group, description } = json('tokens', network, `${address}.json`);
      must(symbol && name && Number.isInteger(decimals), `The token ${at} is not complete.`);
      must(['native', 'wrapped', 'issued', 'bridged'].includes(kind) && (kind === 'native') === (address === 'native'), `The token ${at} has the kind ${kind}.`);
      must(!group || (groups[group] && !testnet), `The token ${at} cannot be in the group ${group}.`);
      const icon = iconOf('tokens', network, address) ?? groups[group]?.icon;
      must(icon && (description || group), `The token ${at} has no icon or no description.`);
      return [address, { symbol, name, decimals, kind, by, group, description, icon }];
    }));
  }

  // Only the hosts that a dapp runs on now. The next owner of an old one can be anyone.
  const hosts = new Set();
  const dapps = Object.fromEntries(idsIn('dapps').map((id) => {
    const { name, domains } = json('dapps', `${id}.json`);
    must(name && domains?.length, `The dapp ${id} is not complete.`);
    for (const host of domains) {
      must(new URL(`https://${host}`).host === host && !hosts.has(host), `The dapp ${id} cannot have the host ${host}.`);
      hosts.add(host);
    }
    return [id, { name, domains }];
  }));

  // One line for each entry: a later update is then easy to read.
  const lines = (entries, pad) => Object.entries(entries).map(([key, value]) => `${pad}${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(',\n');
  const chains = Object.entries(tokens).map(([chainId, list]) => `    ${JSON.stringify(chainId)}: {\n${lines(list, '      ')}\n    }`).join(',\n');
  mkdirSync(join(app, 'src', 'registry'), { recursive: true });
  writeFileSync(join(app, 'src', 'registry', 'registry.json'), `{\n  "commit": ${JSON.stringify(commit)},\n  "groups": {\n${lines(groups, '    ')}\n  },\n  "dapps": {\n${lines(dapps, '    ')}\n  },\n  "tokens": {\n${chains}\n  }\n}\n`);
  rmSync(art, { recursive: true, force: true });
  for (const file of icons) {
    mkdirSync(join(art, dirname(file)), { recursive: true });
    cpSync(join(data, file), join(art, file));
  }
  cpSync(join(source, 'THIRD-PARTY.md'), join(art, 'THIRD-PARTY.md'));
  console.log(`${Object.values(tokens).reduce((sum, list) => sum + Object.keys(list).length, 0)} tokens, ${Object.keys(groups).length} groups, ${Object.keys(dapps).length} dapps, ${icons.length} icons, from ${commit}`);
} finally {
  rmSync(source, { recursive: true, force: true });
}
