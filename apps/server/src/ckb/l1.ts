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
