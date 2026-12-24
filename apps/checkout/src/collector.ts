import {
  allowanceTransfer,
  hostFunction,
  LocalSigner,
  RpcClient,
  readContextRules,
  readPayoutStatus,
  sendAndWait,
} from '@muxledger/stellar';
import { Keypair, Operation } from '@stellar/stellar-sdk';

/**
 * Takes what a subscriber allowed, each period. The subscriber added a rule to their own account,
 * once, with their passkey: this key may sign transfers of one token, at most so much per period,
 * to the shop only. Their account checks that on the network, at every payment; this key can do
 * nothing else, and the subscriber can take the rule away at any time.
 */
export interface Collector {
  /** The key that subscribers allow: `G...`. */
  readonly publicKey: string;
  /**
   * How much the rule lets this key take now, and the rule's limits; null if the account has no
   * such rule any more (the subscriber ended it), or it is not this key's.
   */
  allowed(params: { account: string; ruleId: number }): Promise<{ remaining: bigint } | null>;
  /** Takes `amount` of the token from the account to `to`, under the rule. Returns the transaction. */
  collect(params: {
    account: string;
    ruleId: number;
    token: string;
    to: string;
    amount: bigint;
  }): Promise<string>;
}

export class CollectError extends Error {}

/** How long a signature for one payment is good for, in ledgers (about five minutes). */
const VALID_LEDGERS = 60;

export function networkCollector(params: {
  rpcUrl: string;
  networkPassphrase: string;
  /** `S...`. Its account pays the network fees of what it collects, so it holds some XLM. */
  secret: string;
}): Collector {
  const rpc = new RpcClient({ url: params.rpcUrl });
  const { networkPassphrase } = params;
  const keypair = Keypair.fromSecret(params.secret);
  const signer = new LocalSigner(params.secret);

  /** The rule, if it is still there and this key signs for it. */
  const ruleOf = async (account: string, ruleId: number) => {
    const rules = await readContextRules(rpc, networkPassphrase, account);
    const rule = rules.find((r) => r.id === ruleId);
    const mine = rule?.signers.find(
      (s) => s.kind === 'external' && Buffer.from(s.publicKey).equals(keypair.rawPublicKey()),
    );
    if (!rule || !mine || mine.kind !== 'external' || rule.policies.length === 0) return null;
    return { rule, verifier: mine.verifier };
  };

  return {
    publicKey: keypair.publicKey(),

    async allowed({ account, ruleId }) {
      const found = await ruleOf(account, ruleId);
      if (!found) return null;
      const status = await readPayoutStatus(rpc, networkPassphrase, {
        policy: found.rule.policies[0]!.address,
        account,
        ruleId,
      });
      return { remaining: status.remainingInWindow };
    },

    async collect({ account, ruleId, token, to, amount }) {
      const found = await ruleOf(account, ruleId);
      if (!found) throw new CollectError('The subscriber ended it.');
      if (found.rule.contract !== token) throw new CollectError('The rule is about another asset.');
      // Signed by this key under their rule; their account checks the limits when it is sent.
      const { call, entry } = await allowanceTransfer({
        rpc,
        networkPassphrase,
        account,
        ruleId,
        token,
        to,
        amount,
        spender: signer,
        ledgers: VALID_LEDGERS,
      });
      try {
        const sent = await sendAndWait({
          rpc,
          networkPassphrase,
          source: keypair,
          operation: Operation.invokeHostFunction({ func: hostFunction(call), auth: [entry] }),
        });
        return sent.hash;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CollectError(
          /balance|insufficient|Error\(Contract, #10\)/i.test(detail)
            ? 'The subscriber’s account holds less than that.'
            : /Limit|#3\d\d|Error\(Contract/i.test(detail)
              ? 'Their account refused it: it is not due yet, or more than they allowed.'
              : `The network did not take it: ${detail.slice(0, 200)}`,
        );
      }
    },
  };
}
