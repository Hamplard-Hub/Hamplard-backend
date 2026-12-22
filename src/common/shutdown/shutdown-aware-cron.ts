import { Logger, OnModuleDestroy } from '@nestjs/common';

export abstract class ShutdownAwareCron implements OnModuleDestroy {
  private readonly shutdownLogger = new Logger(ShutdownAwareCron.name);
  private readonly activeRuns = new Map<string, number>();
  private shutdownComplete?: () => void;

  protected isShuttingDown = false;

  protected async runCron<T>(
    name: string,
    callback: () => Promise<T>,
  ): Promise<T | undefined> {
    if (this.isShuttingDown) {
      this.shutdownLogger.warn(`Skipping "${name}" because shutdown is in progress`);
      return undefined;
    }

    this.activeRuns.set(name, (this.activeRuns.get(name) ?? 0) + 1);
    try {
      return await callback();
    } finally {
      const activeCount = (this.activeRuns.get(name) ?? 1) - 1;
      if (activeCount === 0) {
        this.activeRuns.delete(name);
      } else {
        this.activeRuns.set(name, activeCount);
      }

      if (this.isShuttingDown && this.activeRuns.size === 0) {
        this.shutdownComplete?.();
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    const activeJobs = [...this.activeRuns.entries()]
      .map(([name, count]) => `${name} (${count})`)
      .join(', ');

    this.shutdownLogger.log(
      activeJobs
        ? `Shutdown requested; waiting for active cron job(s): ${activeJobs}`
        : 'Shutdown requested; no active cron jobs',
    );

    if (this.activeRuns.size > 0) {
      await new Promise<void>((resolve) => {
        this.shutdownComplete = resolve;
      });
    }

    this.shutdownLogger.log('Cron jobs stopped');
  }
}
