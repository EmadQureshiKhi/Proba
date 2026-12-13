/**
 * The hub's on-chain wallet funds the hub's side of every new channel (auto-accept). When it runs dry, a new
 * wallet's channel stalls in negotiation and the user waits for nothing, so Proba reads the balance every minute
 * and refuses new top-ups early, with a message that points to the custodial wallet, once no channel is left.
 */
export class HubFunds {
  private shannons: bigint | null = null;
  private checkedAt: Date | null = null;

  /**
   * @param read the hub wallet's on-chain balance in shannons.
   * @param perChannel what one auto-accepted channel takes: the hub's funding amount plus fee and change room.
   */
  constructor(
    private readonly read: () => Promise<bigint>,
    readonly perChannel: bigint,
  ) {}

  async refresh(now = new Date()): Promise<void> {
    this.shannons = await this.read();
    this.checkedAt = now;
  }

  /** New channels the hub can still fund, or null before the first reading. */
  channelsLeft(): number | null {
    return this.shannons === null ? null : Number(this.shannons / this.perChannel);
  }

  snapshot(): { shannons: bigint | null; checkedAt: Date | null; channelsLeft: number | null } {
    return { shannons: this.shannons, checkedAt: this.checkedAt, channelsLeft: this.channelsLeft() };
  }
}
