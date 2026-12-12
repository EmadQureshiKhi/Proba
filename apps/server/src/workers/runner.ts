/**
 * Background loops. Each job runs on its own interval and never overlaps itself.
 * A job that throws is logged and retried on its next tick.
 */
export interface Job {
  name: string;
  everyMs: number;
  run: () => Promise<unknown>;
}

export class JobRunner {
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<string>();
  private stopped = false;

  constructor(private readonly log: (msg: string, err?: unknown) => void) {}

  start(jobs: Job[]): void {
    for (const job of jobs) {
      const tick = async () => {
        if (this.stopped || this.running.has(job.name)) return;
        this.running.add(job.name);
        try {
          await job.run();
        } catch (err) {
          this.log(`job ${job.name} failed`, err);
        } finally {
          this.running.delete(job.name);
        }
      };
      this.timers.push(setInterval(tick, job.everyMs));
      void tick();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    while (this.running.size) await new Promise((r) => setTimeout(r, 50));
  }
}
