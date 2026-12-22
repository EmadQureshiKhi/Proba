/**
 * Testnet sponsorship from a pool of pre-split treasury cells.
 * Each pool cell holds exactly SPONSOR_CELL_SHANNONS (600 CKB + 0.001 CKB fee), so one sponsorship is a
 * one-input, one-output transaction: no change output and no contention between concurrent sponsorships.
 * Cells are reserved in memory while in flight and found again from the chain after a restart.
 */
import { ccc } from "@ckb-ccc/core";
import { CKB } from "./l1.js";

export const SPONSOR_SHANNONS = 600n * CKB;
/**
 * Mainnet rules: a tester's deposit, sent after their first approved step. They open a 200 CKB channel with it
 * (Fiber's 100 CKB reserve plus 100 to spend) and keep 62 CKB on chain, because a leftover cell needs 61 CKB.
 */
export const MAINNET_TESTER_DEPOSIT_SHANNONS = 262n * CKB;
/** Builders lock campaign budgets in their own channel, so their testnet top-up is larger. */
export const BUILDER_SPONSOR_SHANNONS = 5000n * CKB;
export const SPONSOR_FEE_SHANNONS = 100_000n; // 0.001 CKB, far above the minimum fee for a 1-in-1-out tx
export const SPONSOR_CELL_SHANNONS = SPONSOR_SHANNONS + SPONSOR_FEE_SHANNONS;

/** Capacities of every pool cell kind: transfers out of the treasury never spend these. */
export const POOL_CELL_CAPACITIES = new Set([SPONSOR_SHANNONS, BUILDER_SPONSOR_SHANNONS, MAINNET_TESTER_DEPOSIT_SHANNONS].map((a) => a + SPONSOR_FEE_SHANNONS));

/** The tester deposit (the pool cell size) for a network. */
export function testerDepositShannons(network: "testnet" | "mainnet"): bigint {
  return network === "mainnet" ? MAINNET_TESTER_DEPOSIT_SHANNONS : SPONSOR_SHANNONS;
}

/** Every pre-split top-up cell is spent or reserved: the operator refills the pool from the treasury. */
export class SponsorPoolEmptyError extends Error {
  constructor() {
    super("sponsor pool is empty");
    this.name = "SponsorPoolEmptyError";
  }
}

/** The node could not be asked, or its answer was lost: the transaction may be on its way. Only the chain knows. */
export class SendOutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super(`no answer to the send: ${(cause as Error)?.message ?? cause}`, { cause });
    this.name = "SendOutcomeUnknown";
  }
}
/**
 * A no that holds everywhere. The client asks the next node when one does not answer, and that one can say "already there",
 * "the cell is spent" or "I do not know the cell" about a transaction the first one took, so those say nothing.
 */
export const refusedForGood = (err: unknown): boolean => err instanceof ccc.ErrorClientVerification || err instanceof ccc.ErrorClientMaxFeeRateExceeded;

export class SponsorPool {
  private readonly reserved = new Set<string>();
  private lock: ccc.Script | null = null;

  readonly amount: bigint;
  private readonly cellCapacity: bigint;

  constructor(private readonly signer: ccc.SignerCkbPrivateKey, amount: bigint = SPONSOR_SHANNONS) {
    this.amount = amount;
    this.cellCapacity = amount + SPONSOR_FEE_SHANNONS;
  }

  private async treasuryLock(): Promise<ccc.Script> {
    if (!this.lock) this.lock = (await this.signer.getRecommendedAddressObj()).script;
    return this.lock;
  }

  /** Count spendable pool cells (not reserved here). */
  async available(): Promise<number> {
    let n = 0;
    for await (const cell of this.poolCells()) if (!this.reserved.has(key(cell.outPoint))) n++;
    return n;
  }

  private async *poolCells(): AsyncGenerator<ccc.Cell> {
    const lock = await this.treasuryLock();
    for await (const cell of this.signer.client.findCellsByLock(lock, null, true)) {
      if (cell.cellOutput.capacity === this.cellCapacity && cell.outputData === "0x" && !cell.cellOutput.type) yield cell;
    }
  }

  /**
   * Send this pool's amount to `toAddress` from one reserved pool cell. `beforeSend` gets the hash first, so whoever asked
   * can always find out later whether the money left.
   */
  async sponsor(toAddress: string, beforeSend?: (txHash: `0x${string}`) => Promise<void>): Promise<{ txHash: `0x${string}`; outPoint: string }> {
    const { script: toLock } = await ccc.Address.fromString(toAddress, this.signer.client);
    let chosen: ccc.Cell | null = null;
    for await (const cell of this.poolCells()) {
      const k = key(cell.outPoint);
      if (!this.reserved.has(k)) {
        this.reserved.add(k);
        chosen = cell;
        break;
      }
    }
    if (!chosen) throw new SponsorPoolEmptyError();
    const outPoint = key(chosen.outPoint);
    try {
      const tx = ccc.Transaction.from({
        inputs: [{ previousOutput: chosen.outPoint }],
        outputs: [{ lock: toLock, capacity: this.amount }],
        outputsData: ["0x"],
      });
      await tx.addCellDepsOfKnownScripts(this.signer.client, ccc.KnownScript.Secp256k1Blake160);
      await tx.completeInputsByCapacity(this.signer, 0n); // resolves input cell info, adds nothing more
      const signed = await this.signer.signTransaction(tx);
      const txHash = signed.hash() as `0x${string}`;
      await beforeSend?.(txHash);
      await this.signer.client.sendTransaction(signed).catch((err: unknown) => {
        throw refusedForGood(err) ? err : new SendOutcomeUnknown(err);
      });
      return { txHash, outPoint };
    } catch (err) {
      // A cell that may be spent stays reserved.
      if (!(err instanceof SendOutcomeUnknown)) this.reserved.delete(outPoint);
      throw err;
    }
  }
}

function key(op: ccc.OutPoint): string {
  return `${op.txHash}:${op.index}`;
}

/** Split treasury funds into `count` pool cells of `amount` + fee (one transaction), never spending pool cells. */
export async function fillPool(signer: ccc.SignerCkbPrivateKey, count: number, amount: bigint = SPONSOR_SHANNONS): Promise<`0x${string}`> {
  const lock = (await signer.getRecommendedAddressObj()).script;
  const poolCapacities = POOL_CELL_CAPACITIES;
  const need = BigInt(count) * (amount + SPONSOR_FEE_SHANNONS) + 62n * CKB; // room for change and fee
  const tx = ccc.Transaction.from({
    outputs: Array.from({ length: count }, () => ({ lock, capacity: amount + SPONSOR_FEE_SHANNONS })),
    outputsData: Array.from({ length: count }, () => "0x"),
  });
  let gathered = 0n;
  for await (const cell of signer.client.findCellsByLock(lock, null, true)) {
    if (poolCapacities.has(cell.cellOutput.capacity) || cell.cellOutput.type || cell.outputData !== "0x") continue;
    tx.inputs.push(ccc.CellInput.from({ previousOutput: cell.outPoint }));
    gathered += cell.cellOutput.capacity;
    if (gathered >= need) break;
  }
  if (gathered < need) throw new Error(`treasury has ${gathered} shannons outside the pools, needs ${need}`);
  await tx.addCellDepsOfKnownScripts(signer.client, ccc.KnownScript.Secp256k1Blake160);
  await tx.completeFeeBy(signer, 1000n);
  return (await signer.sendTransaction(tx)) as `0x${string}`;
}
