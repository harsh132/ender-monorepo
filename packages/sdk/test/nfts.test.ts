// `bun test` in packages/sdk: NFTs found in the logs, read on the chain and through a metadata fetch, sent, on a local anvil chain.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Wallet, encodeBase64, id, parseEther, toUtf8Bytes, zeroPadValue } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  createAccounts,
  createNftDiscovery,
  createNfts,
  createSend,
  nftKeys,
  openWalletDb,
  resolveUri,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SendState,
  type Sql,
  type Store,
  type TokensState,
} from '../src';
import { getMeta } from '../src/db';

const ANVIL = Bun.which('anvil');
const PORT = 23_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

/**
 * Test NFTs (solc 0.8.24, optimizer 200 runs), from this Solidity. Anyone mints; the safe transfers
 * ask a receiver that is a contract.
 *
 *   contract Nft721 {
 *     constructor(string memory n) { name = n; }
 *     function supportsInterface(bytes4 i) external pure returns (bool) { return i == 0x01ffc9a7 || i == 0x80ac58cd || i == 0x5b5e139f; }
 *     function mint(address to, uint256 id, string calldata u) external { require(owners[id] == address(0)); owners[id] = to; uris[id] = u; emit Transfer(address(0), to, id); }
 *     function ownerOf(uint256 id) external view returns (address o) { o = owners[id]; require(o != address(0)); }
 *     function tokenURI(uint256 id) external view returns (string memory) { return uris[id]; }
 *     function safeTransferFrom(address from, address to, uint256 id) external {
 *       require(owners[id] == from && msg.sender == from); owners[id] = to; emit Transfer(from, to, id);
 *       if (to.code.length > 0) require(IReceiver721(to).onERC721Received(msg.sender, from, id, "") == 0x150b7a02);
 *     }
 *   }
 *   contract Nft1155 {
 *     constructor(string memory t) { template = t; }
 *     function supportsInterface(bytes4 i) external pure returns (bool) { return i == 0x01ffc9a7 || i == 0xd9b67a26 || i == 0x0e89341c; }
 *     function uri(uint256) external view returns (string memory) { return template; }
 *     function balanceOf(address a, uint256 id) external view returns (uint256) { return balances[id][a]; }
 *     function balanceOfBatch(address[] calldata a, uint256[] calldata ids) external view returns (uint256[] memory r) { ... balances[ids[i]][a[i]] ... }
 *     function mint(address to, uint256 id, uint256 v) external { balances[id][to] += v; emit TransferSingle(msg.sender, address(0), to, id, v); }
 *     function mintBatch(address to, uint256[] calldata ids, uint256[] calldata vs) external { ... emit TransferBatch(msg.sender, address(0), to, ids, vs); }
 *     function safeTransferFrom(address from, address to, uint256 id, uint256 v, bytes calldata d) external {
 *       require(msg.sender == from && balances[id][from] >= v); balances[id][from] -= v; balances[id][to] += v; emit TransferSingle(msg.sender, from, to, id, v);
 *       if (to.code.length > 0) require(IReceiver1155(to).onERC1155Received(msg.sender, from, id, v, d) == 0xf23a6e61);
 *     }
 *   }
 */
const NFT721_CODE =
  '0x608060405234801562000010575f80fd5b5060405162000ae338038062000ae383398101604081905262000033916200005c565b5f620000408282620001b4565b505062000280565b634e487b7160e01b5f52604160045260245ffd5b5f60208083850312156200006e575f80fd5b82516001600160401b038082111562000085575f80fd5b818501915085601f83011262000099575f80fd5b815181811115620000ae57620000ae62000048565b604051601f8201601f19908116603f01168101908382118183101715620000d957620000d962000048565b816040528281528886848701011115620000f1575f80fd5b5f93505b82841015620001145784840186015181850187015292850192620000f5565b5f86848301015280965050505050505092915050565b600181811c908216806200013f57607f821691505b6020821081036200015e57634e487b7160e01b5f52602260045260245ffd5b50919050565b601f821115620001af57805f5260205f20601f840160051c810160208510156200018b5750805b601f840160051c820191505b81811015620001ac575f815560010162000197565b50505b505050565b81516001600160401b03811115620001d057620001d062000048565b620001e881620001e184546200012a565b8462000164565b602080601f8311600181146200021e575f8415620002065750858301515b5f19600386901b1c1916600185901b17855562000278565b5f85815260208120601f198616915b828110156200024e578886015182559484019460019091019084016200022d565b50858210156200026c57878501515f19600388901b60f8161c191681555b505060018460011b0185555b505050505050565b610855806200028e5f395ff3fe608060405234801561000f575f80fd5b5060043610610060575f3560e01c806301ffc9a71461006457806306fdde031461008c57806342842e0e146100a15780636352211e146100b6578063c87b56dd146100e1578063d3fc9864146100f4575b5f80fd5b61007761007236600461055f565b610107565b60405190151581526020015b60405180910390f35b610094610158565b6040516100839190610581565b6100b46100af3660046105e3565b6101e3565b005b6100c96100c436600461061c565b61038e565b6040516001600160a01b039091168152602001610083565b6100946100ef36600461061c565b6103e2565b6100b4610102366004610633565b610481565b5f6301ffc9a760e01b6001600160e01b03198316148061013757506380ac58cd60e01b6001600160e01b03198316145b806101525750635b5e139f60e01b6001600160e01b03198316145b92915050565b5f8054610164906106b3565b80601f0160208091040260200160405190810160405280929190818152602001828054610190906106b3565b80156101db5780601f106101b2576101008083540402835291602001916101db565b820191905f5260205f20905b8154815290600101906020018083116101be57829003601f168201915b505050505081565b5f818152600160205260409020546001600160a01b0384811691161480156102135750336001600160a01b038416145b6102505760405162461bcd60e51b81526020600482015260096024820152686e6f7420796f75727360b81b60448201526064015b60405180910390fd5b5f8181526001602052604080822080546001600160a01b0319166001600160a01b0386811691821790925591518493918716917fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef91a46001600160a01b0382163b1561038957604051630a85bd0160e11b81523360048201526001600160a01b03848116602483015260448201839052608060648301525f608483015283169063150b7a029060a4016020604051808303815f875af1158015610315573d5f803e3d5ffd5b505050506040513d601f19601f8201168201806040525081019061033991906106eb565b6001600160e01b03191663150b7a0260e01b146103895760405162461bcd60e51b815260206004820152600e60248201526d3737ba1030903932b1b2b4bb32b960911b6044820152606401610247565b505050565b5f818152600160205260409020546001600160a01b0316806103dd5760405162461bcd60e51b815260206004820152600860248201526737379037bbb732b960c11b6044820152606401610247565b919050565b5f8181526002602052604090208054606091906103fe906106b3565b80601f016020809104026020016040519081016040528092919081815260200182805461042a906106b3565b80156104755780601f1061044c57610100808354040283529160200191610475565b820191905f5260205f20905b81548152906001019060200180831161045857829003601f168201915b50505050509050919050565b5f838152600160205260409020546001600160a01b0316156104ce5760405162461bcd60e51b81526020600482015260066024820152651b5a5b9d195960d21b6044820152606401610247565b5f83815260016020908152604080832080546001600160a01b0319166001600160a01b03891617905560029091529020610509828483610765565b5060405183906001600160a01b038616905f907fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef908290a450505050565b6001600160e01b03198116811461055c575f80fd5b50565b5f6020828403121561056f575f80fd5b813561057a81610547565b9392505050565b5f602080835283518060208501525f5b818110156105ad57858101830151858201604001528201610591565b505f604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b03811681146103dd575f80fd5b5f805f606084860312156105f5575f80fd5b6105fe846105cd565b925061060c602085016105cd565b9150604084013590509250925092565b5f6020828403121561062c575f80fd5b5035919050565b5f805f8060608587031215610646575f80fd5b61064f856105cd565b935060208501359250604085013567ffffffffffffffff80821115610672575f80fd5b818701915087601f830112610685575f80fd5b813581811115610693575f80fd5b8860208285010111156106a4575f80fd5b95989497505060200194505050565b600181811c908216806106c757607f821691505b6020821081036106e557634e487b7160e01b5f52602260045260245ffd5b50919050565b5f602082840312156106fb575f80fd5b815161057a81610547565b634e487b7160e01b5f52604160045260245ffd5b601f82111561038957805f5260205f20601f840160051c8101602085101561073f5750805b601f840160051c820191505b8181101561075e575f815560010161074b565b5050505050565b67ffffffffffffffff83111561077d5761077d610706565b6107918361078b83546106b3565b8361071a565b5f601f8411600181146107c2575f85156107ab5750838201355b5f19600387901b1c1916600186901b17835561075e565b5f83815260208120601f198716915b828110156107f157868501358255602094850194600190920191016107d1565b508682101561080d575f1960f88860031b161c19848701351681555b505060018560011b018355505050505056fea2646970667358221220e2219f2ac245229fa35904404fcb89d88656a95628760681675455a64101160664736f6c63430008180033';
const NFT1155_CODE =
  '0x608060405234801562000010575f80fd5b5060405162000e0f38038062000e0f83398101604081905262000033916200005d565b6001620000418282620001b5565b505062000281565b634e487b7160e01b5f52604160045260245ffd5b5f60208083850312156200006f575f80fd5b82516001600160401b038082111562000086575f80fd5b818501915085601f8301126200009a575f80fd5b815181811115620000af57620000af62000049565b604051601f8201601f19908116603f01168101908382118183101715620000da57620000da62000049565b816040528281528886848701011115620000f2575f80fd5b5f93505b82841015620001155784840186015181850187015292850192620000f6565b5f86848301015280965050505050505092915050565b600181811c908216806200014057607f821691505b6020821081036200015f57634e487b7160e01b5f52602260045260245ffd5b50919050565b601f821115620001b057805f5260205f20601f840160051c810160208510156200018c5750805b601f840160051c820191505b81811015620001ad575f815560010162000198565b50505b505050565b81516001600160401b03811115620001d157620001d162000049565b620001e981620001e284546200012b565b8462000165565b602080601f8311600181146200021f575f8415620002075750858301515b5f19600386901b1c1916600185901b17855562000279565b5f85815260208120601f198616915b828110156200024f578886015182559484019460019091019084016200022e565b50858210156200026d57878501515f19600388901b60f8161c191681555b505060018460011b0185555b505050505050565b610b80806200028f5f395ff3fe608060405234801561000f575f80fd5b5060043610610079575f3560e01c8063156e29f611610058578063156e29f6146100e65780634e1273f4146100fb578063d81d0a151461011b578063f242432a1461012e575f80fd5b8062fdd58e1461007d57806301ffc9a7146100a35780630e89341c146100c6575b5f80fd5b61009061008b3660046106c1565b610141565b6040519081526020015b60405180910390f35b6100b66100b1366004610701565b610168565b604051901515815260200161009a565b6100d96100d4366004610723565b6101b5565b60405161009a919061073a565b6100f96100f4366004610786565b610247565b005b61010e6101093660046107fe565b6102c8565b60405161009a9190610865565b6100f96101293660046108a8565b6103b7565b6100f961013c366004610923565b6104a1565b5f818152602081815260408083206001600160a01b03861684529091529020545b92915050565b5f6301ffc9a760e01b6001600160e01b0319831614806101985750636cdb3d1360e11b6001600160e01b03198316145b806101625750506001600160e01b0319166303a24d0760e21b1490565b6060600180546101c4906109c1565b80601f01602080910402602001604051908101604052809291908181526020018280546101f0906109c1565b801561023b5780601f106102125761010080835404028352916020019161023b565b820191905f5260205f20905b81548152906001019060200180831161021e57829003601f168201915b50505050509050919050565b5f828152602081815260408083206001600160a01b038716845290915281208054839290610276908490610a0d565b909155505060408051838152602081018390526001600160a01b038516915f9133917fc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62910160405180910390a4505050565b60608367ffffffffffffffff8111156102e3576102e3610a20565b60405190808252806020026020018201604052801561030c578160200160208202803683370190505b5090505f5b848110156103ae575f8085858481811061032d5761032d610a34565b9050602002013581526020019081526020015f205f87878481811061035457610354610a34565b90506020020160208101906103699190610a48565b6001600160a01b03166001600160a01b031681526020019081526020015f205482828151811061039b5761039b610a34565b6020908102919091010152600101610311565b50949350505050565b5f5b8381101561043e578282828181106103d3576103d3610a34565b905060200201355f808787858181106103ee576103ee610a34565b9050602002013581526020019081526020015f205f886001600160a01b03166001600160a01b031681526020019081526020015f205f8282546104319190610a0d565b90915550506001016103b9565b50846001600160a01b03165f6001600160a01b0316336001600160a01b03167f4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb878787876040516104929493929190610a91565b60405180910390a45050505050565b336001600160a01b0387161480156104d857505f848152602081815260408083206001600160a01b038a1684529091529020548311155b6105155760405162461bcd60e51b81526020600482015260096024820152686e6f7420796f75727360b81b60448201526064015b60405180910390fd5b5f848152602081815260408083206001600160a01b038a16845290915281208054859290610544908490610ac2565b90915550505f848152602081815260408083206001600160a01b038916845290915281208054859290610578908490610a0d565b909155505060408051858152602081018590526001600160a01b03808816929089169133917fc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62910160405180910390a46001600160a01b0385163b1561069e5760405163f23a6e6160e01b81526001600160a01b0386169063f23a6e619061060e9033908a908990899089908990600401610ad5565b6020604051808303815f875af115801561062a573d5f803e3d5ffd5b505050506040513d601f19601f8201168201806040525081019061064e9190610b2f565b6001600160e01b03191663f23a6e6160e01b1461069e5760405162461bcd60e51b815260206004820152600e60248201526d3737ba1030903932b1b2b4bb32b960911b604482015260640161050c565b505050505050565b80356001600160a01b03811681146106bc575f80fd5b919050565b5f80604083850312156106d2575f80fd5b6106db836106a6565b946020939093013593505050565b6001600160e01b0319811681146106fe575f80fd5b50565b5f60208284031215610711575f80fd5b813561071c816106e9565b9392505050565b5f60208284031215610733575f80fd5b5035919050565b5f602080835283518060208501525f5b818110156107665785810183015185820160400152820161074a565b505f604082860101526040601f19601f8301168501019250505092915050565b5f805f60608486031215610798575f80fd5b6107a1846106a6565b95602085013595506040909401359392505050565b5f8083601f8401126107c6575f80fd5b50813567ffffffffffffffff8111156107dd575f80fd5b6020830191508360208260051b85010111156107f7575f80fd5b9250929050565b5f805f8060408587031215610811575f80fd5b843567ffffffffffffffff80821115610828575f80fd5b610834888389016107b6565b9096509450602087013591508082111561084c575f80fd5b50610859878288016107b6565b95989497509550505050565b602080825282518282018190525f9190848201906040850190845b8181101561089c57835183529284019291840191600101610880565b50909695505050505050565b5f805f805f606086880312156108bc575f80fd5b6108c5866106a6565b9450602086013567ffffffffffffffff808211156108e1575f80fd5b6108ed89838a016107b6565b90965094506040880135915080821115610905575f80fd5b50610912888289016107b6565b969995985093965092949392505050565b5f805f805f8060a08789031215610938575f80fd5b610941876106a6565b955061094f602088016106a6565b94506040870135935060608701359250608087013567ffffffffffffffff80821115610979575f80fd5b818901915089601f83011261098c575f80fd5b81358181111561099a575f80fd5b8a60208285010111156109ab575f80fd5b6020830194508093505050509295509295509295565b600181811c908216806109d557607f821691505b6020821081036109f357634e487b7160e01b5f52602260045260245ffd5b50919050565b634e487b7160e01b5f52601160045260245ffd5b80820180821115610162576101626109f9565b634e487b7160e01b5f52604160045260245ffd5b634e487b7160e01b5f52603260045260245ffd5b5f60208284031215610a58575f80fd5b61071c826106a6565b8183525f6001600160fb1b03831115610a78575f80fd5b8260051b80836020870137939093016020019392505050565b604081525f610aa4604083018688610a61565b8281036020840152610ab7818587610a61565b979650505050505050565b81810381811115610162576101626109f9565b6001600160a01b03878116825286166020820152604081018590526060810184905260a06080820181905281018290525f828460c08401375f60c0848401015260c0601f19601f8501168301019050979650505050505050565b5f60208284031215610b3f575f80fd5b815161071c816106e956fea264697066735822122027d7d253500d8e9ed775860f3251b7d75b350033a8fea368610e6a12a4961bc564736f6c63430008180033';

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await chain.getBlockNumber();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
});
afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};
const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, key: 'custom-31337', chainId: 31337, name: 'Local', shortName: 'Local', rpcUrls: [RPC], builtIn: false, isTestnet: false };
const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
const noSends = store<SendState>({ phase: 'ready', transactions: [], error: null });
const NFT = new Interface([
  'function mint(address to, uint256 id, string u)',
  'function mint(address to, uint256 id, uint256 v)',
  'function mintBatch(address to, uint256[] ids, uint256[] vs)',
  'function safeTransferFrom(address from, address to, uint256 id)',
]);
const GATEWAY = 'https://gw.test/ipfs/';
const json = (o: unknown) => `data:application/json;base64,${encodeBase64(toUtf8Bytes(JSON.stringify(o)))}`;

/** A metadata server through `fetchBytes`: the URLs asked for, and the pages. `down`: all, or the URLs that fail; `gate`: each answer waits for it. */
const server = (pages: Record<string, unknown>) => {
  const asked: string[] = [];
  let down: boolean | ((url: string) => boolean) = false;
  let gate: Promise<void> | null = null;
  return {
    asked,
    setDown: (d: boolean | ((url: string) => boolean)) => void (down = d),
    setGate: (g: Promise<void> | null) => void (gate = g),
    transport: {
      fetchBytes: async (url: string, maxBytes: number) => {
        asked.push(url);
        if (gate) await gate;
        if (typeof down === 'function' ? down(url) : down) throw new Error('Request timed out.');
        expect(maxBytes).toBe(100_000);
        if (!(url in pages)) return { status: 404, type: 'text/plain', bytes: toUtf8Bytes('not found') };
        return { status: 200, type: 'application/json', bytes: toUtf8Bytes(JSON.stringify(pages[url])) };
      },
    },
  };
};

const setup = async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (code: string, arg: string) => (await (await deployer.sendTransaction({ data: code + AbiCoder.defaultAbiCoder().encode(['string'], [arg]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [me, `0x${parseEther('10').toString(16)}`]);
  const tx = async (to: string, data: string) => void (await (await deployer.sendTransaction({ to, data })).wait());
  const mint721 = (c: string, id: bigint, uri: string, to = me) => tx(c, NFT.encodeFunctionData('mint(address,uint256,string)', [to, id, uri]));
  const mint1155 = (c: string, id: bigint, v: bigint) => tx(c, NFT.encodeFunctionData('mint(address,uint256,uint256)', [me, id, v]));
  return { deployer, deploy, words, db, accounts, me, tx, mint721, mint1155 };
};

const it = ANVIL ? test : test.skip;

it('nfts: found in the logs (ERC-721, ERC-1155 single and batch) with their metadata; not an ad, one sent on, one before the window; add and hide', async () => {
  const w = await setup();
  const old = await w.deploy(NFT721_CODE, 'Old Apes');
  await w.mint721(old, 9n, json({ name: 'Old #9' }));
  await chain.send('anvil_mine', ['0x1e']);
  const apes = await w.deploy(NFT721_CODE, 'Test Apes');
  const ad = await w.deploy(NFT721_CODE, 'Visit claim-apes.com');
  const items = await w.deploy(NFT1155_CODE, 'https://meta.test/{id}.json');
  await w.mint721(apes, 1n, json({ name: 'Ape \u200b#1', image: 'ipfs://QmImg/1.png' }));
  await w.mint721(apes, 2n, 'ipfs://QmMeta/2');
  await w.mint721(apes, 3n, json({ name: 'Ape #3' }));
  // #3 goes on to another address: the log says it came, the chain says it is not here.
  const signer = w.accounts.signer(0).connect(chain);
  await (await signer.sendTransaction({ to: apes, data: NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [w.me, w.deployer.address, 3n]) })).wait();
  await w.mint721(ad, 1n, json({ name: 'Free' }));
  await w.mint1155(items, 5n, 3n);
  await w.tx(items, NFT.encodeFunctionData('mintBatch', [w.me, [6n, 7n], [1n, 2n]]));
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  const meta = server({
    [`${GATEWAY}QmMeta/2`]: { name: 'Ape #2', image_data: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    [`https://meta.test/${hex(5)}.json`]: { name: 'Sword', image: 'https://img.test/sword.png' },
    [`https://meta.test/${hex(6)}.json`]: { name: 'Shield', image: 'http://img.test/shield.png' },
    [`https://meta.test/${hex(7)}.json`]: { name: 'Bow', image_url: 'ar://bow' },
  });

  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport, ipfsGateway: GATEWAY });
  await nfts.open(w.db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 20, chunkBlocks: 7, reorgBlocks: 2, learnPerScan: 10 });
  await discovery.open(w.db, w.words);
  await until(() => discovery.getState().phase === 'idle' && nfts.getState().nfts.length === 5);
  const list = () => nfts.getState().nfts.map((x) => [x.contract === apes ? 'apes' : x.contract === items ? 'items' : x.contract, x.tokenId, x.standard, x.balance, x.name, x.collection, x.image, x.metadata]);
  expect(list()).toEqual([
    ['apes', '1', 'erc721', '1', 'Ape #1', 'Test Apes', `${GATEWAY}QmImg/1.png`, true],
    ['apes', '2', 'erc721', '1', 'Ape #2', 'Test Apes', `data:image/svg+xml;base64,${encodeBase64(toUtf8Bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))}`, true],
    ['items', '5', 'erc1155', '3', 'Sword', null, 'https://img.test/sword.png', true],
    // An http image is not read; an ar:// one goes through arweave.net.
    ['items', '6', 'erc1155', '1', 'Shield', null, null, true],
    ['items', '7', 'erc1155', '2', 'Bow', null, 'https://arweave.net/bow', true],
  ]);
  expect(nfts.getState().nfts.every((x) => x.owner === w.me.toLowerCase())).toBe(true);
  expect(discovery.getState().errors).toEqual({});
  // Only the metadata at an URL went through the transport; no image (a UI asks `nftImages`).
  expect(meta.asked.sort()).toEqual([`${GATEWAY}QmMeta/2`, ...[5, 6, 7].map((n) => `https://meta.test/${hex(n)}.json`)].sort());
  // The ad is refused, with its block.
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.refused.31337')) ?? '[]').map((x: { a: string }) => x.a)).toEqual([`${ad}:1`]);
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]')).toEqual([]);

  // By hand: the old one, from before the window.
  expect((await nfts.add(31337, old, '9')).map((x) => [x.tokenId, x.name, x.collection])).toEqual([['9', 'Old #9', 'Old Apes']]);
  await expect(nfts.add(31337, apes, '3')).rejects.toThrow("None of the wallet's addresses holds that NFT.");
  await expect(nfts.add(31337, w.deployer.address, '1')).rejects.toThrow('is not an ERC-721 or ERC-1155 contract on Local');
  await expect(nfts.add(31337, apes, '1.5')).rejects.toThrow('whole number');

  // Hidden: off the list, and a scan of its blocks again does not bring it back; a new one comes.
  await nfts.hide(31337, apes, '1');
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`]);
  await w.mint721(apes, 10n, json({ name: 'Ape #10' }));
  await discovery.scan();
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`, 'apes 10']);
  // Kept in the database: the next unlock has the list, without the hidden one.
  await discovery.close();
  await nfts.close();
  await nfts.open(w.db, w.words);
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', `${old} 9`, 'apes 10']);
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  // An add brings a hidden one back.
  await nfts.add(31337, apes, '1');
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  expect(list().at(-1)?.slice(0, 2)).toEqual(['apes', '1']);
  await nfts.close();
}, 30_000);

it('nfts: metadata that does not come: a found NFT waits for it; one added by hand shows, and a refresh reads it', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Slow Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  await w.mint721(apes, 2n, 'https://meta.test/2');
  const meta = server({ 'https://meta.test/1': { name: 'Slow #1' }, 'https://meta.test/2': { name: 'Slow #2' } });
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 20, reorgBlocks: 2 });
  await discovery.open(w.db, w.words);
  await until(() => discovery.getState().phase === 'idle' && meta.asked.length >= 2);
  await discovery.scan();
  expect(nfts.getState().nfts).toEqual([]);
  // Both wait; each one that failed went to the end of the list.
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]').map((x: { a: string }) => x.a).sort()).toEqual([`${apes}:1`, `${apes}:2`]);

  // By hand while the server is down: it shows with no metadata.
  const [added] = await nfts.add(31337, apes, '2');
  expect([added!.name, added!.metadata, added!.collection]).toEqual([null, false, 'Slow Apes']);
  meta.setDown(false);
  await nfts.refresh();
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name, x.metadata])).toEqual([['2', 'Slow #2', true]]);
  // The next scan learns the one that waited.
  await discovery.scan();
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name])).toEqual([['2', 'Slow #2'], ['1', 'Slow #1']]);
  expect(JSON.parse((await getMeta(w.db, 'nftDiscovery.waiting.31337')) ?? '[]')).toEqual([]);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: send an ERC-721 and part of an ERC-1155; the list follows the confirmed sends; refusals', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Send Apes');
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Item' }));
  await w.mint721(apes, 1n, json({ name: 'Ape #1' }));
  await w.mint1155(items, 5n, 3n);
  const tokens = store<TokensState>({ phase: 'ready', tokens: [], error: null });
  const send = createSend({ networks, accounts: w.accounts, tokens, pollMs: 20 });
  await send.open(w.db, w.words);
  const nfts = createNfts({ networks, accounts: w.accounts, send, transport: server({}).transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  await nfts.add(31337, items, '5');
  const to = Wallet.createRandom().address;
  const draft = { network: LOCAL.key, from: 0, to, contract: apes, tokenId: '1' };

  // Refusals: to the holder, more than it holds, a contract that cannot take an NFT, one it does not hold.
  await expect(nfts.preview({ ...draft, to: w.me })).rejects.toThrow('That is the address that holds it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '4' })).rejects.toThrow('The address holds 3 of it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '0' })).rejects.toThrow('more than zero');
  await expect(nfts.preview({ ...draft, to: items })).rejects.toThrow('This transfer fails.');
  await expect(nfts.preview({ ...draft, tokenId: '2' })).rejects.toThrow('That address does not hold that NFT.');

  const p = await nfts.preview(draft);
  expect([p.kind, p.token, p.tokenId, p.amount, p.decimals, p.symbol, p.call?.to.toLowerCase(), p.call?.value]).toEqual(['nft', apes, '1', '1', 0, 'Send Apes', apes, '0']);
  const hash = await send.send(p);
  await until(() => send.getState().transactions.some((t) => t.hash === hash && t.status === 'confirmed'));
  // The confirmed send refreshes the list: the ERC-721 is gone.
  await until(() => !nfts.getState().nfts.some((x) => x.contract === apes));
  expect(await chain.call({ to: apes, data: new Interface(['function ownerOf(uint256)']).encodeFunctionData('ownerOf', [1n]) })).toBe(zeroPadValue(to.toLowerCase(), 32));

  const q = await nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '2' });
  expect([q.kind, q.amount, q.symbol]).toEqual(['nft', '2', 'Item']);
  const hash2 = await send.send(q);
  await until(() => nfts.getState().nfts.some((x) => x.contract === items && x.balance === '1'));
  // The record keeps the ID, also after a lock.
  await send.close();
  await send.open(w.db, w.words);
  expect(send.getState().transactions.map((t) => [t.hash, t.kind, t.token, t.tokenId, t.amount, t.status])).toEqual([
    [hash2, 'nft', items, '5', '2', 'confirmed'],
    [hash, 'nft', apes, '1', '1', 'confirmed'],
  ]);
  await nfts.close();
  await send.close();
}, 30_000);

test('nfts: URIs, and the keys of the logs', () => {
  expect(resolveUri('ipfs://QmX/1.json')).toBe('https://ipfs.io/ipfs/QmX/1.json');
  expect(resolveUri('ipfs://ipfs/QmX/1.json', 'https://gw/ipfs/')).toBe('https://gw/ipfs/QmX/1.json');
  expect(resolveUri('ar://abc')).toBe('https://arweave.net/abc');
  expect(resolveUri(' https://x.test/1 ')).toBe('https://x.test/1');
  for (const no of ['http://x.test/1', 'https://127.0.0.1/1', 'https://192.168.1.2/a', 'https://localhost/a', 'file:///etc/passwd', 'javascript:alert(1)', 'Qm123', '']) expect(resolveUri(no)).toBe(null);
  expect(resolveUri('data:application/json,{}')).toBe('data:application/json,{}');

  const c = '0x00000000000000000000000000000000000000aa';
  const to = zeroPadValue('0x00000000000000000000000000000000000000bb', 32);
  const log = (topics: string[], data = '0x') => ({ address: c, topics, data }) as never;
  const coder = AbiCoder.defaultAbiCoder();
  expect(nftKeys(log([id('Transfer(address,address,uint256)'), to, to, zeroPadValue('0x07', 32)]))).toEqual([`${c}:7`]);
  // An ERC-20's Transfer (3 topics) is not an NFT.
  expect(nftKeys(log([id('Transfer(address,address,uint256)'), to, to], coder.encode(['uint256'], [7n])))).toEqual([]);
  expect(nftKeys(log([id('TransferSingle(address,address,address,uint256,uint256)'), to, to, to], coder.encode(['uint256', 'uint256'], [5n, 3n])))).toEqual([`${c}:5`]);
  expect(nftKeys(log([id('TransferBatch(address,address,address,uint256[],uint256[])'), to, to, to], coder.encode(['uint256[]', 'uint256[]'], [[6n, 7n, 6n], [1n, 2n, 1n]])))).toEqual([`${c}:6`, `${c}:7`]);
  // Data that does not decode.
  expect(nftKeys(log([id('TransferSingle(address,address,address,uint256,uint256)'), to, to, to], '0x01')).length).toBe(0);
});

it('nfts: a hide while a refresh or a scan reads the NFT wins', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Race Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  const meta = server({ 'https://meta.test/1': { name: 'Race #1' }, 'https://meta.test/2': { name: 'Race #2' } });
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  expect(nfts.getState().nfts.map((x) => x.metadata)).toEqual([false]);
  // A refresh reads its metadata again; the user hides it while the read waits.
  meta.setDown(false);
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  const before = meta.asked.length;
  const refreshing = nfts.refresh();
  await until(() => meta.asked.length > before);
  await nfts.hide(31337, apes, '1');
  release();
  await refreshing;
  expect(nfts.getState().nfts).toEqual([]);
  await nfts.close();
  await nfts.open(w.db, w.words);
  expect(nfts.getState().nfts).toEqual([]);

  // A scan learns a new one; the user hides it while its metadata read waits.
  await w.mint721(apes, 2n, 'https://meta.test/2');
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 50, reorgBlocks: 2 });
  await discovery.open(w.db, w.words);
  await until(() => meta.asked.includes('https://meta.test/2'));
  await nfts.hide(31337, apes, '2');
  release();
  await discovery.scan();
  expect(nfts.getState().nfts).toEqual([]);
  expect([nfts.known(31337).has(`${apes}:1`), nfts.known(31337).has(`${apes}:2`)]).toEqual([true, true]);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: metadata that keeps failing does not hold up the rest, in this unlock or the next', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Many Apes');
  const ids = [1, 2, 3, 4, 5, 6];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Many #${i}` }])));
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  // Added by hand while the servers are down: each one failed once, #6 last.
  for (const i of ids) await nfts.add(31337, apes, String(i));
  const named = () => nfts.getState().nfts.map((x) => x.name);
  expect(named()).toEqual([null, null, null, null, null, null]);
  // #1 to #5 stay down; #6 comes back. A refresh reads 5: the oldest failures, #1 to #5, which fail again.
  meta.setDown((url) => !url.endsWith('/6'));
  const before = meta.asked.length;
  await nfts.refresh();
  expect(meta.asked.slice(before).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `https://meta.test/${i}`));
  expect(named()).toEqual([null, null, null, null, null, null]);
  // The next unlock goes on from there: #6 is now the oldest failure.
  await nfts.close();
  await nfts.open(w.db, w.words);
  await until(() => nfts.getState().nfts.some((x) => x.name === 'Many #6'));
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.metadata])).toEqual(ids.map((i) => [String(i), i === 6]));
  await nfts.close();
}, 30_000);

it('nfts: a hide whose write fails changes nothing: a scan that reads the NFT still keeps it', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Flaky Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  // Past the blocks that a scan reads again: only the first scan sees the mint.
  await chain.send('anvil_mine', ['0x5']);
  const meta = server({ 'https://meta.test/1': { name: 'Flaky #1' } });
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  // The database: its next transaction fails once.
  let failNext = false;
  const db = {
    ...w.db,
    transaction: (body: Parameters<typeof w.db.transaction>[0]) => {
      if (!failNext) return w.db.transaction(body);
      failNext = false;
      return Promise.reject(new Error('disk I/O error'));
    },
  };
  const nfts = createNfts({ networks, accounts: w.accounts, send: noSends, transport: meta.transport });
  await nfts.open(db, w.words);
  const discovery = createNftDiscovery({ networks, accounts: w.accounts, nfts, windowBlocks: 50, reorgBlocks: 2 });
  await discovery.open(db, w.words);
  await until(() => meta.asked.includes('https://meta.test/1'));
  failNext = true;
  await expect(nfts.hide(31337, apes, '1')).rejects.toThrow('disk I/O error');
  release();
  await until(() => discovery.getState().phase === 'idle');
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name])).toEqual([['1', 'Flaky #1']]);
  expect(nfts.known(31337).has(`${apes}:1`)).toBe(true);
  await discovery.close();
  await nfts.close();
}, 30_000);

it('nfts: metadata retries skip a network that left the list, and a read that fails on the chain counts as a try', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Far Apes');
  const ids = [1, 2, 3, 4, 5];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Far #${i}` }])));
  meta.setDown(true);
  // Two more networks on this chain: one leaves the list, the other's RPC stops answering.
  const GONE: NetworkInfo = { ...LOCAL, key: 'custom-999', chainId: 999 };
  const DEAD: NetworkInfo = { ...LOCAL, key: 'custom-998', chainId: 998 };
  let shown = [LOCAL, GONE, DEAD];
  const nets: Store<NetworksState> = { getState: () => ({ phase: 'ready', networks: shown, active: LOCAL, showTestnets: true, error: null }), subscribe: () => () => {} };
  const nfts = createNfts({ networks: nets, accounts: w.accounts, send: noSends, transport: meta.transport, metadataPerRefresh: 2 });
  await nfts.open(w.db, w.words);
  // Added while the servers are down, the oldest failures first: #1 and #2 on GONE, #3 and #4 on DEAD, #5 here.
  for (const [chainId, i] of [[999, 1], [999, 2], [998, 3], [998, 4], [31337, 5]] as const) await nfts.add(chainId, apes, String(i));
  shown = [LOCAL, { ...DEAD, rpcUrls: ['http://127.0.0.1:1'] }];
  meta.setDown(false);
  const before = meta.asked.length;
  // Two retries a refresh: not GONE's (no network); DEAD's, which fail on the chain. #5 waits.
  await nfts.refresh();
  expect(meta.asked.length).toBe(before);
  await nfts.refresh();
  expect(nfts.getState().nfts.find((x) => x.chainId === 31337)?.name).toBe('Far #5');
  await nfts.close();
}, 30_000);
