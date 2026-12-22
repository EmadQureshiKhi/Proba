/** What a failed payment means for the tester; fnn's own words stay at the end for the builder. */
export function payFailure(raw: string | null): string {
  const m = raw ?? "";
  if (/expired/i.test(m)) return "This invoice has expired, so nothing was paid. Get a new one from the app.";
  if (/no path|route|graph|unreachable|not found/i.test(m)) return `Your wallet found no route to this app's node, so nothing was paid. Pay from the wallet inside the app and paste the preimage, or tell the builder. (${m})`;
  if (/insufficient|balance|capacity|liquidity/i.test(m)) return `Your wallet does not hold enough for this invoice, so nothing was paid. (${m})`;
  return m ? `The payment failed and nothing left your wallet. (${m})` : "The payment failed. Nothing left your wallet.";
}
