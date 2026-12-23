import type { Network } from "@proba/shared";
/** Small typed fetch wrapper for Proba's API. Errors carry the server's stable code. */
export class ApiCallError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "ApiCallError";
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: "same-origin",
    });
  } catch {
    throw new ApiCallError(0, "network", "Proba could not be reached.");
  }
  const text = await res.text().catch(() => "");
  let data: { error?: { code?: string; message?: string; details?: unknown } } | undefined;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // Not from Proba's API: a proxy's error page while the server restarts, or a sign-in page of the network.
    throw new ApiCallError(res.ok ? 502 : res.status, "unreadable", "Proba's server did not answer.");
  }
  if (!res.ok) {
    const e = data?.error ?? {};
    throw new ApiCallError(res.status, e.code ?? "http_error", e.message ?? `HTTP ${res.status}`, e.details);
  }
  return data as T;
}

export interface HubInfo {
  pubkey: string;
  peerId: string;
  wsAddr: string;
  network: Network;
  /** The public CKB node this wallet uses. */
  ckbRpcUrl: string;
  /** Those it can choose from, the preferred one first. */
  ckbRpcUrls?: string[];
  lab: boolean;
  /** False once the hub cannot fund another channel; null where the server does not watch it. */
  fundsNewChannels?: boolean | null;
  /** Which network's rules apply (mainnet rules can be rehearsed on testnet). */
  rules?: Network;
  /** The opener's side of a new channel in shannons; builder null: they fund from their own deposit. */
  channelFunding?: { tester: string; builder: string | null };
  custodial?: boolean;
  /** Today's CKB/USD rate, for wallet balances (campaign amounts use the campaign's frozen rate). */
  ckbUsdRate?: number;
}
