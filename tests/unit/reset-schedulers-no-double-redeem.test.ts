import test from "node:test";
import assert from "node:assert/strict";
import {
  createBankedResetAutoApplyState,
  createDefaultBankedResetAutoApplyDeps,
  runBankedResetAutoApplyTick,
} from "../../src/lib/services/bankedResetAutoApply.ts";
import {
  createCodexAutospendState,
  createDefaultCodexAutospendDeps,
  runCodexAutospendTick,
} from "../../src/lib/services/codexResetCreditAutospend.ts";

test("bankedResetAutoApply and codexResetCreditAutospend do not double-redeem the same credit (concurrent & back-to-back)", async () => {
  const redeemedIds = new Set<string>();
  let redeemCalls = 0;

  const conn = {
    id: "conn-1",
    provider: "codex" as const,
    authType: "oauth",
    isActive: true,
    rateLimitedUntil: new Date(Date.now() + 60_000).toISOString(),
  };

  const credit = {
    id: "cred-1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    amount: 10,
  };

  const bankedState = createBankedResetAutoApplyState();
  const codexState = createCodexAutospendState();

  const redeemOnce = async (id: string) => {
    if (redeemedIds.has(id)) return false;
    redeemedIds.add(id);
    redeemCalls++;
    return true;
  };

  const bankedDeps = {
    ...createDefaultBankedResetAutoApplyDeps(),
    getSettings: async () => ({
      bankedResetAutoApply: {
        enabled: true,
        codex: { enabled: true, mode: "eager" },
      },
    }),
    getProviderConnections: async () => [conn],
    listCredits: async () => ({ credits: [credit] }),
    redeemCredit: async (_c: unknown, id: string) => {
      const ok = await redeemOnce(id);
      return { ok };
    },
    recordAudit: async () => {},
  };

  const codexDeps = {
    ...createDefaultCodexAutospendDeps(),
    getSettings: async () => ({
      codexSpendExpiringResetCredits: { enabled: true },
    }),
    getProviderConnections: async () => [conn],
    spend: async () => {
      const ok = await redeemOnce(credit.id);
      return { spent: ok ? [credit] : [] };
    },
  };

  await Promise.all([
    runBankedResetAutoApplyTick(bankedDeps as never, bankedState),
    runCodexAutospendTick(codexDeps as never, codexState),
  ]);
  await runBankedResetAutoApplyTick(bankedDeps as never, bankedState);
  await runCodexAutospendTick(codexDeps as never, codexState);

  assert.equal(redeemCalls, 1);
});
