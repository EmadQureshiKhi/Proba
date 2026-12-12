/** Which app node is Proba's own labelled sample merchant (set once at startup), so DTOs can label it. */
let samplePubkey: string | null = null;

export function setSampleMerchantPubkey(pubkey: string | null): void {
  samplePubkey = pubkey ? pubkey.replace(/^0x/, "").toLowerCase() : null;
}

export function isSampleMerchant(pubkey: string | null | undefined): boolean {
  return Boolean(samplePubkey && pubkey && pubkey.replace(/^0x/, "").toLowerCase() === samplePubkey);
}
