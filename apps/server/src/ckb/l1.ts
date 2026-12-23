import { ccc } from "@ckb-ccc/core";
import type { Network } from "@proba/shared";

/** L1 access through CCC for one network. */
export function ckbClient(network: Network, rpcUrl?: string): ccc.Client {
  if (network === "mainnet") return rpcUrl ? new ccc.ClientPublicMainnet({ url: rpcUrl }) : new ccc.ClientPublicMainnet();
  return rpcUrl ? new ccc.ClientPublicTestnet({ url: rpcUrl }) : new ccc.ClientPublicTestnet();
}

/** The network a CLI works on: PROBA_NETWORK, testnet by default. */
export function cliNetwork(): Network {
  const n = process.env.PROBA_NETWORK ?? "testnet";
  if (n !== "testnet" && n !== "mainnet") throw new Error(`PROBA_NETWORK must be testnet or mainnet, not ${n}`);
  return n;
}

/** The CCC client a CLI uses: PROBA_NETWORK and CKB_RPC_URL from the environment. */
export function cliClient(): ccc.Client {
  return ckbClient(cliNetwork(), process.env.CKB_RPC_URL);
}

export function signerFor(client: ccc.Client, secretKey: string): ccc.SignerCkbPrivateKey {
  return new ccc.SignerCkbPrivateKey(client, secretKey);
}

export async function addressOf(client: ccc.Client, secretKey: string): Promise<string> {
  return (await signerFor(client, secretKey).getRecommendedAddress());
}

export async function balanceShannons(client: ccc.Client, address: string): Promise<bigint> {
  const { script } = await ccc.Address.fromString(address, client);
  return client.getBalanceSingle(script);
}

/** Send `shannons` from the signer to `toAddress`; returns the transaction hash. */
export async function transfer(
  signer: ccc.SignerCkbPrivateKey,
  toAddress: string,
  shannons: bigint,
  feeRate = 1000n,
): Promise<`0x${string}`> {
  const { script: lock } = await ccc.Address.fromString(toAddress, signer.client);
  const tx = ccc.Transaction.from({ outputs: [{ lock, capacity: shannons }] });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);
  return (await signer.sendTransaction(tx)) as `0x${string}`;
}

/** What a transaction sent from one address to a script, all of it and nothing else; null: the network does not show such a one. */
export async function sentFrom(client: ccc.Client, txHash: string, fromAddress: string, to: { code_hash: string; hash_type: string; args: string }): Promise<bigint | null> {
  const found = await client.getTransaction(txHash).catch(() => undefined);
  if (!found || found.status === "rejected" || found.status === "unknown") return null;
  const { inputs, outputs } = found.transaction;
  const target = ccc.Script.from({ codeHash: to.code_hash, hashType: to.hash_type as "type", args: to.args });
  if (outputs.length !== 1 || !outputs[0]!.lock.eq(target) || !inputs[0]) return null;
  const spent = inputs[0].previousOutput;
  const source = await client.getTransaction(spent.txHash).catch(() => undefined);
  const { script: from } = await ccc.Address.fromString(fromAddress, client);
  return source?.transaction.outputs[Number(spent.index)]?.lock.eq(from) ? outputs[0]!.capacity : null;
}

export async function waitForTx(client: ccc.Client, txHash: string, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.getTransaction(txHash);
    if (res?.status === "committed") return;
    if (res?.status === "rejected") throw new Error(`Transaction ${txHash} rejected: ${res.reason ?? "unknown"}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Transaction ${txHash} not committed within ${timeoutMs} ms`);
}

export const CKB = 100_000_000n;
