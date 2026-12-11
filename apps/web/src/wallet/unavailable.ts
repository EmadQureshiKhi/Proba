/** The controller in place before anyone signs in: always locked, never touches a node. */
import { LOCKED_STATE, type PayResult, type WalletController, type WalletState } from "./controller";

const MESSAGE = "Your wallet is locked. Sign in or unlock it first.";

export class IdleWalletController implements WalletController {
  private readonly state: WalletState = { ...LOCKED_STATE };

  getState(): WalletState {
    return this.state;
  }

  subscribe(listener: (s: WalletState) => void): () => void {
    listener(this.state);
    return () => undefined;
  }

  async start(): Promise<void> {
    throw new Error(MESSAGE);
  }

  async stop(): Promise<void> {}

  async issueInvoice(): Promise<{ invoice: string; paymentHash: string }> {
    throw new Error(MESSAGE);
  }

  async payInvoice(): Promise<PayResult> {
    throw new Error(MESSAGE);
  }

  async fulfilInvoiceRequests(): Promise<number> {
    return 0;
  }
}
