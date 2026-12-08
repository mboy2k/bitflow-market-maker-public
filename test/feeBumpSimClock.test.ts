import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as v6 from '@stacks/transactions';
import * as v7 from 'stacks-tx-v7';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// Simulated-chain verification of the fee-bump deadline fix.
//
// The real builders, the real broadcast paths and the real
// submitWithConfirmation loop run end to end; only the two things that would
// touch the network are stubbed:
//   - makeContractCall / broadcastTransaction (both stacks libs) record every
//     signed tx and register it with the simulated chain;
//   - fetchJson (the tx-status lookup) advances a fake wall clock and answers
//     from the simulated chain, whose clock can skew against the wall clock.
//
// The chain mines a tx once chain time reaches its scheduled mine time, and
// only as a success while chain time is still within the tx's router
// deadline; past it, the tx is mined as abort_by_response (the on-chain
// ERR_DEADLINE_PASSED outcome). A nonce group resolves at most once: after
// any sibling reaches a terminal state the rest read dropped_replace_by_fee.
//
// This file intentionally uses only APIs that exist before and after the
// fix (builders take an explicit prepare-time deadline; the deadline slot is
// read as the trailing function argument), so the same suite runs against
// the pre-fix code, where the deadline assertions fail.

interface SignRecord {
  atMs: number;
  args: unknown[];
  nonce: string;
  fee: string;
  postConditions: unknown;
  postConditionMode: unknown;
  deadlineSec: number | null;
}

const signs: SignRecord[] = [];
let pendingSign: SignRecord | null = null;
let txCounter = 0;

interface ChainTx {
  txId: string;
  deadlineSec: number | null;
  mineAtChainSec: number | null;
  terminal: string | null;
}

const chain = {
  skewSec: 0,
  pollStepMs: 30_000,
  lookupFailures: 0,
  mineDelaySec: Number.POSITIVE_INFINITY as number,
  mineDelayByIndex: null as null | ((idx: number) => number),
  txs: [] as ChainTx[],
  successes: 0,
  reset(): void {
    this.skewSec = 0;
    this.pollStepMs = 30_000;
    this.lookupFailures = 0;
    this.mineDelaySec = Number.POSITIVE_INFINITY;
    this.mineDelayByIndex = null;
    this.txs = [];
    this.successes = 0;
  },
};

const chainNowSec = (): number => Math.floor(Date.now() / 1000) + chain.skewSec;

const registerTx = (txId: string, deadlineSec: number | null): void => {
  const idx = chain.txs.length;
  const delay = chain.mineDelayByIndex ? chain.mineDelayByIndex(idx) : chain.mineDelaySec;
  chain.txs.push({
    txId,
    deadlineSec,
    mineAtChainSec: delay === Number.POSITIVE_INFINITY ? null : chainNowSec() + delay,
    terminal: null,
  });
};

const chainStatus = (rawId: string): string => {
  const id = rawId.replace(/^0x/, '');
  const tx = chain.txs.find((t) => t.txId.replace(/^0x/, '') === id);
  if (!tx) return 'pending';
  if (tx.terminal) return tx.terminal;
  // A nonce group resolves at most once.
  if (chain.txs.some((t) => t.terminal)) return 'dropped_replace_by_fee';
  if (tx.mineAtChainSec !== null && chainNowSec() >= tx.mineAtChainSec) {
    tx.terminal =
      tx.deadlineSec !== null && chainNowSec() > tx.deadlineSec ? 'abort_by_response' : 'success';
    if (tx.terminal === 'success') chain.successes += 1;
    return tx.terminal;
  }
  if (chain.txs.indexOf(tx) < chain.txs.length - 1) return 'dropped_replace_by_fee';
  return 'pending';
};

type CvToString = (cv: unknown) => string;

const recordSign = (opts: {
  functionArgs: unknown[];
  nonce: unknown;
  fee: unknown;
  postConditions: unknown;
  postConditionMode: unknown;
}, cvStr: CvToString): SignRecord => {
  const args = opts.functionArgs;
  const m = /\(some u(\d+)\)/.exec(cvStr(args[args.length - 1]));
  const rec: SignRecord = {
    atMs: Date.now(),
    args,
    nonce: String(opts.nonce),
    fee: String(opts.fee),
    postConditions: opts.postConditions,
    postConditionMode: opts.postConditionMode,
    deadlineSec: m ? Number(m[1]) : null,
  };
  signs.push(rec);
  pendingSign = rec;
  return rec;
};

const completeBroadcast = (): { txid: string } => {
  const txid = (++txCounter).toString(16).padStart(64, '0');
  if (pendingSign) {
    registerTx(`0x${txid}`, pendingSign.deadlineSec);
    pendingSign = null;
  }
  return { txid };
};

vi.mock('stacks-tx-v7', async () => {
  const actual = await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts, (cv) => actual.cvToString(cv as never));
      return {};
    },
    broadcastTransaction: async () => completeBroadcast(),
  };
});

vi.mock('@stacks/transactions', async () => {
  const actual = await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions');
  return {
    ...actual,
    makeContractCall: async (opts: Parameters<typeof recordSign>[0]) => {
      recordSign(opts, (cv) => actual.cvToString(cv as never));
      return {};
    },
    broadcastTransaction: async () => completeBroadcast(),
  };
});

vi.mock('../src/stacks', async () => {
  const actual = await vi.importActual<typeof import('../src/stacks')>('../src/stacks');
  return {
    ...actual,
    fetchJson: async (url: string) => {
      // Each lookup costs pollStepMs of wall time: polling is how the
      // confirmation window is spent.
      vi.setSystemTime(Date.now() + chain.pollStepMs);
      if (chain.lookupFailures > 0) {
        chain.lookupFailures -= 1;
        throw new Error('simulated tx lookup failure');
      }
      return { tx_status: chainStatus(url.split('/tx/').pop() ?? '') };
    },
  };
});

const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const SIGNER = 'SP15VM42Q85WEKQFW9NQDKKCFNJF2NG2VBTPR6CBR';
const T0 = Date.UTC(2026, 11, 5, 0, 0, 0);
const TTL = 120;
const NONCE = 7;
const saved = { ...CONFIG };

const pool = () => poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
// What the prepare* functions stamp at plan time: now + TTL, in unix seconds.
const prepareDeadline = (): number => Math.floor(Date.now() / 1000) + TTL;
const deadlineAt = (signMs: number): number => Math.floor(signMs / 1000) + TTL;

const runAdd = (positions: Parameters<typeof buildAddLiquidityCall>[1]) => {
  const call = buildAddLiquidityCall(pool(), positions, SIGNER, {
    activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 },
    deadline: prepareDeadline(),
  });
  return submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
    BigInt(50_000),
    'sim add',
  );
};

const runWithdraw = (positions: Parameters<typeof buildWithdrawLiquidityCall>[1]) => {
  const call = buildWithdrawLiquidityCall(pool(), positions, SIGNER, { deadline: prepareDeadline() });
  return submitWithConfirmation(
    (fee) => broadcastLiquidity(call, { address: SIGNER, nonce: NONCE, fee }),
    BigInt(50_000),
    'sim withdraw',
  );
};

const runSwap = (plan: { amountIn: bigint; minReceived: bigint; xForY: boolean }) => {
  const call = buildSwapCall(
    {
      poolContract: POOL,
      xToken: CONFIG.BASE_TOKEN_CONTRACT,
      yToken: CONFIG.QUOTE_TOKEN_CONTRACT,
      amountIn: plan.amountIn,
      minReceived: plan.minReceived,
      xForY: plan.xForY,
      maxSteps: 10,
      deadline: prepareDeadline(),
    },
    SIGNER,
  );
  return submitWithConfirmation(
    (fee) => signAndBroadcast(call, { address: SIGNER, nonce: NONCE, fee }),
    BigInt(50_000),
    'sim swap',
  );
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  signs.length = 0;
  pendingSign = null;
  txCounter = 0;
  chain.reset();
  Object.assign(CONFIG, {
    SIGNER_KEY: 'stubbed-signing',
    TX_DEADLINE_SECONDS: TTL,
    TX_CONFIRMATION_TIMEOUT_MS: 120_000,
    TX_POLL_INTERVAL_MS: 1,
    TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5,
    MAX_TX_FEE_USTX: 150_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(CONFIG, saved);
});

// Every broadcast of a bump sequence must carry a deadline stamped at its own
// sign time, while nonce, the non-deadline arguments, the post-conditions and
// the fee schedule stay exactly as prepared / configured.
const expectBumpInvariants = (cvStr: CvToString, preparedArgs: unknown[]): void => {
  const argStrings = (args: unknown[]): string[] => args.slice(0, -1).map((a) => cvStr(a));
  for (const s of signs) {
    expect(s.deadlineSec).toBe(deadlineAt(s.atMs));
    expect(s.nonce).toBe(String(NONCE));
    expect(argStrings(s.args)).toEqual(argStrings(preparedArgs));
    expect(s.postConditions).toBe(signs[0].postConditions);
    expect(s.postConditionMode).toBe(signs[0].postConditionMode);
  }
  expect(signs.map((s) => s.fee)).toEqual(['50000', '75000', '112500', '150000']);
};

describe('simulated clock: submit + 3 fee bumps, nothing ever confirms', () => {
  const cases: { name: string; run: () => Promise<unknown>; cvStr: CvToString }[] = [
    {
      name: 'add-liquidity, small amounts',
      run: () =>
        runAdd([
          { binId: 500, offset: 0, xAmount: BigInt(1_000), yAmount: BigInt(1_000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) },
        ]),
      cvStr: (cv) => v7.cvToString(cv as never),
    },
    {
      name: 'add-liquidity, large amounts across 3 bins',
      run: () =>
        runAdd([
          { binId: 499, offset: -1, xAmount: BigInt(4_000_000_000), yAmount: BigInt(3_900_000_000), minDlp: BigInt(3_800_000), maxXFee: BigInt(10_000), maxYFee: BigInt(10_000) },
          { binId: 500, offset: 0, xAmount: BigInt(5_000_000_000), yAmount: BigInt(5_100_000_000), minDlp: BigInt(4_900_000), maxXFee: BigInt(10_000), maxYFee: BigInt(10_000) },
          { binId: 501, offset: 1, xAmount: BigInt(4_500_000_000), yAmount: BigInt(4_600_000_000), minDlp: BigInt(4_400_000), maxXFee: BigInt(10_000), maxYFee: BigInt(10_000) },
        ]),
      cvStr: (cv) => v7.cvToString(cv as never),
    },
    {
      name: 'withdrawal, small amount',
      run: () => runWithdraw([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]),
      cvStr: (cv) => v7.cvToString(cv as never),
    },
    {
      name: 'withdrawal, large amounts across 3 bins',
      run: () =>
        runWithdraw([
          { binId: 499, amount: BigInt(2_500_000_000), minX: BigInt(2_400_000_000), minY: BigInt(2_450_000_000) },
          { binId: 500, amount: BigInt(3_000_000_000), minX: BigInt(2_900_000_000), minY: BigInt(2_950_000_000) },
          { binId: 501, amount: BigInt(2_750_000_000), minX: BigInt(2_650_000_000), minY: BigInt(2_700_000_000) },
        ]),
      cvStr: (cv) => v7.cvToString(cv as never),
    },
    {
      name: 'swap, small amount (x for y)',
      run: () => runSwap({ amountIn: BigInt(1_000), minReceived: BigInt(900), xForY: true }),
      cvStr: (cv) => v6.cvToString(cv as never),
    },
    {
      name: 'swap, large amount (y for x)',
      run: () => runSwap({ amountIn: BigInt(2_000_000_000), minReceived: BigInt(1_900_000_000), xForY: false }),
      cvStr: (cv) => v6.cvToString(cv as never),
    },
  ];

  for (const c of cases) {
    it(`${c.name}: 4 broadcasts, each deadline = its own sign time + TTL`, async () => {
      const res = (await c.run()) as { ok: boolean; status: string; bumps: number; fee: bigint };
      expect(res).toMatchObject({ ok: false, status: 'timeout', bumps: 3, fee: BigInt(150_000) });
      expect(signs).toHaveLength(4);
      expectBumpInvariants(c.cvStr, signs[0].args);
      // The first bump is signed the moment the confirmation window closes,
      // i.e. at or after the prepare-time deadline (stamped at T0) — exactly
      // the situation the fix addresses.
      expect(signs[1].atMs / 1000).toBeGreaterThanOrEqual(Math.floor(T0 / 1000) + TTL);
      expect(chain.successes).toBe(0);
    });
  }
});

describe('simulated clock: edge cases', () => {
  it('confirmation arriving mid-bump-sequence resolves to the original, once', async () => {
    // Chain runs 60s behind the wall clock. The original is mined 150
    // chain-seconds after broadcast, so the first confirmation window (120s
    // of wall time) expires and one bump goes out before the original lands.
    chain.skewSec = -60;
    chain.mineDelayByIndex = (idx) => (idx === 0 ? 150 : Number.POSITIVE_INFINITY);
    const res = await runAdd([
      { binId: 500, offset: 0, xAmount: BigInt(1_000), yAmount: BigInt(1_000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) },
    ]);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1, fee: BigInt(75_000) });
    expect(res.txId).toBe(chain.txs[0].txId);
    expect(signs).toHaveLength(2);
    // The bump was signed after the prepare-time deadline had passed; it
    // still has to carry its own fresh deadline.
    expect(signs[1].deadlineSec).toBe(deadlineAt(signs[1].atMs));
    // Exactly one terminal outcome for the whole nonce group.
    expect(chain.successes).toBe(1);
    expect(chainStatus(chain.txs[1].txId)).toBe('dropped_replace_by_fee');
  });

  it('original and bump reaching the miner in the same round still resolve once', async () => {
    chain.skewSec = -60;
    chain.mineDelayByIndex = (idx) => (idx === 0 ? 150 : 0);
    const res = await runSwap({ amountIn: BigInt(5_000), minReceived: BigInt(4_500), xForY: true });
    expect(res.ok).toBe(true);
    expect(res.txId).toBe(chain.txs[0].txId);
    expect(chain.successes).toBe(1);
    expect(chainStatus(chain.txs[1].txId)).toBe('dropped_replace_by_fee');
  });

  it('tx lookup errors are treated as pending, not as failure', async () => {
    chain.lookupFailures = 3;
    chain.mineDelaySec = 30;
    const res = await runWithdraw([{ binId: 500, amount: BigInt(10), minX: BigInt(1), minY: BigInt(1) }]);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 0 });
    expect(signs).toHaveLength(1);
    expect(chain.successes).toBe(1);
  });

  it('clock skew: chain 90s ahead of wall — the bump still lands inside its deadline', async () => {
    // The original never mines. The bump is signed 120 wall-seconds after
    // prepare time, when chain time is already 210s past it: a prepare-time
    // deadline (prepare + 120s) is long expired on-chain, while a deadline
    // re-stamped at sign time (sign + 120s) still has room.
    chain.skewSec = 90;
    chain.pollStepMs = 10_000;
    chain.mineDelayByIndex = (idx) => (idx === 0 ? Number.POSITIVE_INFINITY : 20);
    const res = await runAdd([
      { binId: 500, offset: 0, xAmount: BigInt(2_000), yAmount: BigInt(2_000), minDlp: BigInt(1), maxXFee: BigInt(0), maxYFee: BigInt(0) },
    ]);
    expect(res).toMatchObject({ ok: true, status: 'success', bumps: 1 });
    expect(res.txId).toBe(chain.txs[1].txId);
    expect(signs[1].deadlineSec).toBe(deadlineAt(signs[1].atMs));
    expect(chain.successes).toBe(1);
  });

  it('fee-cap exhaustion stops at timeout_max_fee and never exceeds the cap', async () => {
    CONFIG.MAX_TX_FEE_USTX = 60_000;
    const res = await runSwap({ amountIn: BigInt(1_000), minReceived: BigInt(900), xForY: true });
    expect(res).toMatchObject({ ok: false, status: 'timeout_max_fee', bumps: 1, fee: BigInt(60_000) });
    expect(signs).toHaveLength(2);
    expect(signs.map((s) => s.fee)).toEqual(['50000', '60000']);
    for (const s of signs) expect(BigInt(s.fee) <= BigInt(60_000)).toBe(true);
    expect(chain.successes).toBe(0);
  });
});
