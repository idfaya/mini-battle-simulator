const MODULUS = 2_147_483_647;

export class SeededRandom {
  private state: number;

  constructor(seed = 1, private readonly multiplier = 48_271, private readonly increment = 0,
    private readonly wrapProduct = false) {
    const normalized = Number.isFinite(seed) ? Math.floor(seed) : 1;
    this.state = Math.max(1, ((normalized % MODULUS) + MODULUS) % MODULUS);
  }

  get currentState() { return this.state; }

  integer(min: number, max: number) {
    // Existing browser expedition seeds were generated with signed 32-bit integer multiplication.
    const product = this.wrapProduct ? (Math.imul(this.state, this.multiplier) + this.increment) | 0
      : this.state * this.multiplier + this.increment;
    this.state = ((product % MODULUS) + MODULUS) % MODULUS;
    let low = Math.floor(min);
    let high = Math.floor(max);
    if (high < low) [low, high] = [high, low];
    return low + this.state % (high - low + 1);
  }

  pick<T>(items: readonly T[]): T | undefined {
    return items.length ? items[this.integer(0, items.length - 1)] : undefined;
  }

  weightedPick<T>(items: readonly T[], weight: (item: T) => number): T | undefined {
    const weights = items.map((item) => Math.max(0, weight(item) || 0));
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (total <= 0) return items[0];
    let threshold = this.integer(1, total);
    for (let index = 0; index < items.length; ++index) {
      threshold -= weights[index];
      if (threshold <= 0) return items[index];
    }
    return items[items.length - 1];
  }
}
