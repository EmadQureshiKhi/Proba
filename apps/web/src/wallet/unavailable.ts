/** The controller in place while there is no wallet: before anyone signs in, and while its code loads or when it did not. */
import { LOCKED_STATE, type PayResult, type WalletController, type WalletState } from "./controller";

const MESSAGE = "Your wallet is locked. Sign in or unlock it first.";

export class IdleWalletController implements WalletController {
  constructor(private readonly state: WalletState = { ...LOCKED_STATE }) {}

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
