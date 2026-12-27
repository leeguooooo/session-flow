// How often a driven run is looked at. Every look starts processes (ocs read, tmux), so a run in
// which nothing has happened for a while is looked at less often. Pace only decides when to look;
// what a look finds is still the only evidence of anything.
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./types";

export const FAST_MS = 1000, SLOW_MS = 5000, QUIET_AFTER_MS = 30_000;
// Checked while waiting between looks. These are file stats, not processes.
const SLICE_MS = 200;

// A worker's sandbox may write .protocol, not the run directory itself.
const wakeFile = (dir: string) => join(dir, ".protocol", "wake");
// Tells a waiting driver that something just happened. Only a hint: the driver reads the evidence
// itself, and without the hint it finds the same thing at its next look.
export function nudge(dir: string) { try { writeFileSync(wakeFile(dir), String(Date.now()), { mode: 0o600 }); } catch {} }
function wakeStamp(dir: string): number { try { return statSync(wakeFile(dir)).mtimeMs; } catch { return 0; } }

// What counts as a change: the state a person would see, not bookkeeping such as promptAt.
export function fingerprint(run: Run): string {
  return JSON.stringify([run.status, ...Object.values(run.steps).map(s => [s.status, s.actor, s.error, s.lifecycle, s.host, s.job?.phase, s.possibleKeychainSince, !!s.result])]);
}

export class Pace {
  // Looks the driver has finished; watchers follow it so that one look serves all of them.
  beats = 0;
  private changedAt: number;
  private seen: string;
  private wake: number;
  private prompt = false;
  constructor(private run: Run, private now: () => number = Date.now) {
    this.changedAt = now(); this.seen = fingerprint(run); this.wake = wakeStamp(run.dir);
  }
  // A watcher that reloads the record passes each new copy; the driver changes its own in place.
  follow(run: Run) {
    this.run = run;
    const seen = fingerprint(run);
    if (seen === this.seen) return false;
    this.seen = seen; this.changed(); return true;
  }
  changed() { this.changedAt = this.now(); }
  // While a prompt waits for the user, both the prompt and its answer must show up at once.
  waitingForUser(on: boolean) { if (on !== this.prompt) this.changed(); this.prompt = on; }
  interval(): number {
    const starting = Object.values(this.run.steps).some(s => ["dispatching", "launching", "starting"].includes(s.status));
    return starting || this.prompt || this.now() - this.changedAt < QUIET_AFTER_MS ? FAST_MS : SLOW_MS;
  }
  beat() {
    this.beats++; this.follow(this.run);
  }
  // Until the next look is due, or something asks for one now. The interval is read again on every
  // slice, so a change noticed meanwhile shortens a wait that has already begun.
  async wait() {
    const from = this.now();
    while (this.now() - from < this.interval()) {
      const wake = wakeStamp(this.run.dir);
      if (wake !== this.wake) { this.wake = wake; this.changed(); return; }
      if (existsSync(join(this.run.dir, "cancel.request"))) return;
      await Bun.sleep(Math.min(SLICE_MS, Math.max(1, this.interval() - (this.now() - from))));
    }
  }
}
