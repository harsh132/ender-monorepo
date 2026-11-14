// `bun test` in packages/sdk: the engine channel's JSON keeps bigints, also after a library gives BigInt a toJSON.
import { afterEach, expect, test } from 'bun:test';

import { decode, encode } from '../src/engine/protocol';

const proto = BigInt.prototype as unknown as { toJSON?: () => string };
afterEach(() => {
  delete proto.toJSON;
});

const sample = { id: 3, ok: true, result: { gasEstimate: 1_152_038n, list: [1n, 'x', { amount: 2n ** 70n }], none: null, date: new Date(0) } };

test('protocol: bigints cross the channel as bigints, nested, in arrays and alone', () => {
  const back = decode<typeof sample>(encode(sample));
  expect(back.result.gasEstimate).toBe(1_152_038n);
  expect(back.result.list).toEqual([1n, 'x', { amount: 2n ** 70n }]);
  expect(back.result.date as unknown).toBe('1970-01-01T00:00:00.000Z');
  expect(decode(encode(5n))).toBe(5n);
});

test("protocol: the same after RAILGUN's broadcaster client gives BigInt a toJSON (it does at its first send)", () => {
  // As `BroadcasterTransaction.encryptTransaction` does, for the whole realm.
  proto.toJSON = function (this: bigint) {
    return this.toString();
  };
  expect(JSON.stringify({ a: 1n })).toBe('{"a":"1"}');
  const back = decode<typeof sample>(encode(sample));
  expect(typeof back.result.gasEstimate).toBe('bigint');
  expect(back.result.list).toEqual([1n, 'x', { amount: 2n ** 70n }]);
  expect(decode(encode(5n))).toBe(5n);
});

test("protocol: a bigint that an object's own toJSON gives is a bigint too, with and without the patch", () => {
  const wrapped = { a: { toJSON: () => 7n }, b: [{ toJSON: () => 8n }] };
  expect(decode(encode(wrapped))).toEqual({ a: 7n, b: [8n] });
  proto.toJSON = function (this: bigint) {
    return this.toString();
  };
  expect(decode(encode(wrapped))).toEqual({ a: 7n, b: [8n] });
});

