/**
 * One finite spending cap shared by concurrent tasks in a single process.
 *
 * A request reserves its worst-case cost before it is sent. When the response
 * arrives, the reservation is replaced by the provider-reported cost. If the
 * cost is unknown (missing field, network failure, cancellation mid-request),
 * the full reservation stays charged. Reservation is synchronous, so two tasks
 * cannot both claim the same remaining budget.
 */
export interface SpendTicket { settle(actualUsd: number | null): void }

export class SpendPool {
  private spentUsd = 0;
  private reservedUsd = 0;
  private knownUsd = 0;
  private unknown = false;
  constructor(readonly capUsd: number) {
    if (!Number.isFinite(capUsd) || capUsd <= 0) throw new RangeError('Shared cap must be finite and positive');
  }
  available(): number { return Math.max(0, this.capUsd - this.spentUsd - this.reservedUsd); }
  /** Upper bound on spend so far: reported costs plus full reservations for unknown or in-flight requests. */
  committedUsd(): number { return this.spentUsd + this.reservedUsd; }
  /** Sum of provider-reported costs across all settled requests, including failed tasks. */
  reportedUsd(): number { return this.knownUsd; }
  /** True when at least one settled request had no reported cost. */
  hasUnknownCost(): boolean { return this.unknown; }
  reserve(amountUsd: number): SpendTicket | undefined {
    if (!Number.isFinite(amountUsd) || amountUsd < 0 || amountUsd > this.available()) return undefined;
    this.reservedUsd += amountUsd;
    let open = true;
    return {
      settle: (actualUsd) => {
        if (!open) return;
        open = false;
        this.reservedUsd -= amountUsd;
        const known = typeof actualUsd === 'number' && Number.isFinite(actualUsd) && actualUsd >= 0;
        if (known) this.knownUsd += actualUsd; else this.unknown = true;
        this.spentUsd += known ? actualUsd : amountUsd;
      },
    };
  }
}
