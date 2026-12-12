import type { Clock, TimerHandle } from "../../src/types";

interface PendingTimer {
  id: number;
  at: number;
  callback: () => void;
  unrefed: boolean;
}

/** Lets queued promise callbacks and fake I/O run to completion. */
export async function settle(rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * A clock whose time moves only when a test says so. Timers fire in order
 * from advance(), each after the promise work the previous one started.
 */
export class FakeClock implements Clock {
  private nowMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, PendingTimer>();

  constructor(startMs = Date.UTC(2026, 0, 1, 12)) {
    this.nowMs = startMs;
  }

  now(): number {
    return this.nowMs;
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    const timer: PendingTimer = { id: this.nextId, at: this.nowMs + Math.max(0, ms), callback, unrefed: false };
    this.nextId += 1;
    this.timers.set(timer.id, timer);
    return {
      id: timer.id,
      unref: () => {
        timer.unrefed = true;
      },
    };
  }

  clearTimeout(handle: TimerHandle): void {
    if (typeof handle === "object" && handle !== null && "id" in handle && typeof handle.id === "number") {
      this.timers.delete(handle.id);
    }
  }

  /** Delays of the pending timers from now, soonest first. */
  pendingDelays(): number[] {
    return [...this.timers.values()].map((timer) => timer.at - this.nowMs).sort((a, b) => a - b);
  }

  /** Whether every pending timer is unref'd (would not keep a process alive). */
  allUnrefed(): boolean {
    return [...this.timers.values()].every((timer) => timer.unrefed);
  }

  /** Moves time without firing timers, for span durations. */
  tick(ms: number): void {
    this.nowMs += ms;
  }

  /** Moves time forward, firing the timers that come due on the way. */
  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    // Work already started may be about to set a timer: let it.
    await settle();
    for (;;) {
      const due = [...this.timers.values()]
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) {
        break;
      }
      this.timers.delete(due.id);
      this.nowMs = due.at;
      due.callback();
      await settle();
    }
    this.nowMs = target;
    await settle();
  }
}
