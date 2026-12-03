/**
 * Attribution tags: the ERC-8021 suffix lands at the end of swap/payout
 * calldata, and plain approval calldata carries no tag.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';
import {
  decodeTag,
  getAttributionCode,
  hasAttributionTag,
  tagCallData,
} from '../src/attribution.js';

const ERC20_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

const SPENDER = '0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3' as const;
const RECIPIENT = '0x1111111111111111111111111111111111111111' as const;

describe('tagCallData', () => {
  test('swap data ends with the tag and decodes to the configured code', () => {
    const swapData = '0x12345678abcdef' as Hex;
    const tagged = tagCallData(swapData);
    assert.ok(tagged.startsWith(swapData), 'original calldata is preserved as a prefix');
    const decoded = decodeTag(tagged);
    assert.ok(decoded, 'tag decodes');
    assert.equal(decoded.schemaId, 0);
    assert.deepEqual(decoded.codes, [getAttributionCode()]);
  });

  test('payout transfer data carries the tag', () => {
    const transferData = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [RECIPIENT, 1_839_898n],
    });
    const tagged = tagCallData(transferData);
    assert.equal(hasAttributionTag(tagged, getAttributionCode()), true);
    // The transfer itself is unchanged apart from the suffix.
    assert.ok(tagged.startsWith(transferData));
  });

  test('tagging is idempotent-safe: tagging tagged data keeps one code', () => {
    const data = '0xdeadbeef' as Hex;
    const once = tagCallData(data);
    const twice = tagCallData(once);
    const decoded = decodeTag(twice);
    assert.ok(decoded);
    assert.deepEqual(decoded.codes, [getAttributionCode()]);
  });
});

describe('approval stays untagged', () => {
  test('plain approve calldata has no tag', () => {
    const approveData = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [SPENDER, 1_000_000n],
    });
    assert.equal(decodeTag(approveData), null);
    assert.equal(hasAttributionTag(approveData), false);
  });

  test('the agent never tags approval data (tagCallData is only applied to swap/payout)', () => {
    // This test documents the rule: approval calldata is built by
    // ensureApproval in textile.ts, which never calls tagCallData.
    // Here we assert the raw approve bytes decode to no tag.
    const approveData = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [SPENDER, 0n],
    });
    assert.equal(hasAttributionTag(approveData, getAttributionCode()), false);
  });
});

describe('getAttributionCode', () => {
  test('defaults to the dev placeholder when ATTRIBUTION_CODE is unset', () => {
    // .env is not loaded in tests; the placeholder is the documented default.
    assert.equal(getAttributionCode(), 'celo_test1234');
  });
});
