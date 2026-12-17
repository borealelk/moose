const minute = 60_000;

function numeric(headers: Headers, ...names: string[]): number | undefined {
  for (const name of names) {
    const value = headers.get(name);
    if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  }
}

function retryAt(headers: Headers, now: number) {
  const value = headers.get('retry-after');
  if (!value) return 0;
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(at) && at > now ? at : 0;
}

// One instance per provider. All callers share the same admission check,
// including retries and requests with trace recording disabled.
export class ProviderRate {
  private starts: number[] = [];
  private research: number[] = [];
  private failures = 0;
  private openUntil = 0;
  private share = 0.9;

  setDemand(foreground: number) {
    // More demand than the two foreground slots signals a backlog.
    this.share = foreground === 0 ? 1 : foreground <= 2 ? 0.4 : 0.05;
  }

  state() {
    const { starts, research, failures, openUntil, finished, cooldown, penalty,
      remaining, reset, remoteSpacing, limit, latency, throttles } = this;
    return { starts, research, failures, openUntil, finished, cooldown, penalty,
      remaining, reset, remoteSpacing, limit, latency, throttles };
  }

  restore(state: Partial<ReturnType<ProviderRate['state']>>) {
    const blank = new ProviderRate(this.gap, undefined, this.sharedByDefault).state();
    for (const k of Object.keys(blank) as (keyof typeof blank)[]) {
      Object.assign(this, { [k]: state[k] ?? blank[k] });
    }
  }
  private finished = 0;
  private cooldown = 0;
  private penalty = 1;
  private remaining?: number;
  private reset = 0;
  private remoteSpacing = 0;
  private limit?: number;
  private latency = 0;
  private throttles = 0;
  readonly capacity: number;

  constructor(readonly gap: number, rpm?: number, private sharedByDefault = false) {
    const ceiling = gap ? Math.floor(minute / gap) : Infinity;
    this.capacity = Math.min(ceiling, rpm ?? Infinity);
  }

  snapshot(now: number, background = false) {
    while (this.starts.length && this.starts[0] <= now - minute) this.starts.shift();
    if (this.reset <= now) {
      this.remaining = this.limit = undefined;
      this.reset = this.remoteSpacing = 0;
    }
    while (this.research.length && this.research[0] <= now - minute) this.research.shift();
    const rpm = this.starts.length;
    // Keep room for foreground discovery even during a long research pass.
    const budget = background ? Math.max(1, Math.floor(this.capacity * this.share)) : this.capacity;
    const localSlots = Math.max(0, Math.min(this.capacity - rpm, background ? budget - this.research.length : Infinity));
    const reserve = this.limit ? Math.min(this.limit - 1, Math.ceil(this.limit * 0.1)) : 1;
    const remoteSlots = this.remaining == null ? Infinity : Math.max(0, this.remaining - reserve);
    const spacing = Math.ceil(Math.max(this.gap * this.penalty, minute / this.capacity, this.remoteSpacing));
    const slots = Math.min(localSlots, remoteSlots);
    const next = Math.max(now, this.cooldown, this.openUntil,
      this.finished ? this.finished + spacing : 0,
      rpm >= this.capacity ? this.starts[rpm - this.capacity] + minute : 0,
      background && this.research.length >= budget ? this.research[this.research.length - budget] + minute : 0,
      remoteSlots ? 0 : this.reset);
    return {
      requestsLastMinute: rpm, researchLastMinute: this.research.length, researchShare: this.share,
      circuit: this.openUntil > now ? 'open' : this.openUntil ? 'half-open' : 'closed',
      openUntil: this.openUntil || null, consecutiveFailures: this.failures,
      budgetPerMinute: Number.isFinite(budget) ? budget : null,
      remaining: Number.isFinite(slots) ? slots : null,
      reportedRemaining: this.remaining ?? null, reportedLimit: this.limit ?? null,
      resetAt: this.reset || null, cooldownUntil: this.cooldown > now ? this.cooldown : null,
      spacingMs: spacing, waitMs: next - now, latencyMs: Math.ceil(this.latency), throttles: this.throttles,
    };
  }

  start(now: number, background = false) {
    if (background) this.research.push(now);
    this.starts.push(now);
    if (this.remaining != null) this.remaining = Math.max(0, this.remaining - 1);
  }

  finish(now: number, status: number, headers: Headers) {
    this.finished = now;
    const duration = Math.max(0, now - (this.starts.at(-1) ?? now));
    this.latency = this.latency ? this.latency * 0.8 + duration * 0.2 : duration;
    if (status === 0 || status === 408 || status >= 500) {
      if (++this.failures >= 3) this.openUntil = now + Math.min(300000, 30000 * 2 ** (this.failures - 3));
    } else {
      this.failures = this.openUntil = 0;
    }
    const retry = retryAt(headers, now);
    const zone = headers.get('x-ratelimit-zone')?.toLowerCase();
    // A shared server pool gives no information about our private allowance.
    const shared = zone === 'global' || (!zone && this.sharedByDefault && !headers.has('ratelimit-remaining'));
    const left = numeric(headers, 'ratelimit-remaining', 'x-ratelimit-remaining', 'x-discogs-ratelimit-remaining');
    const limit = numeric(headers, 'ratelimit-limit', 'x-ratelimit-limit', 'x-discogs-ratelimit');
    const delta = numeric(headers, 'ratelimit-reset');
    const epoch = shared ? undefined : numeric(headers, 'x-ratelimit-reset');
    const until = delta != null ? now + delta * 1000 :
      epoch == null ? 0 : epoch >= 1e12 ? epoch : epoch >= 1e9 ? epoch * 1000 : now + epoch * 1000;
    if (!shared && left != null) {
      this.remaining = left;
      this.limit = limit || this.limit;
      this.reset = until > now ? until : now + minute;
      // Spread the remaining calls across the reported window. A missing
      // reset gives no basis for inferring the length of a provider's quota.
      this.remoteSpacing = until > now && left > 0 ? (until - now) / left : 0;
    }
    this.cooldown = Math.max(this.cooldown, retry);
    if (status === 429 || status === 503) {
      this.throttles++;
      this.penalty = Math.min(status === 503 && shared ? 4 : 16, this.penalty * 2);
      this.cooldown = Math.max(this.cooldown, now + 1250 * this.penalty, until > now ? until : 0);
    } else if (status >= 200 && status < 400) {
      this.penalty = Math.max(1, this.penalty * (shared ? 0.65 : 0.9));
    }
  }
}
