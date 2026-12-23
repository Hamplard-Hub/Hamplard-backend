import { ShutdownAwareCron } from './shutdown-aware-cron';

class TestShutdownAwareCron extends ShutdownAwareCron {
  run(callback: () => Promise<void>) {
    return this.runCron('test-job', callback);
  }

  get shutdownRequested() {
    return this.isShuttingDown;
  }
}

describe('ShutdownAwareCron', () => {
  it('stops accepting jobs and waits for active work during shutdown', async () => {
    const service = new TestShutdownAwareCron();
    let finishJob: () => void = () => undefined;
    const job = service.run(
      () =>
        new Promise<void>((resolve) => {
          finishJob = resolve;
        }),
    );

    const shutdown = service.onModuleDestroy();
    expect(service.shutdownRequested).toBe(true);

    await expect(service.run(async () => undefined)).resolves.toBeUndefined();
    let shutdownFinished = false;
    void shutdown.then(() => {
      shutdownFinished = true;
    });
    await Promise.resolve();
    expect(shutdownFinished).toBe(false);

    finishJob!();
    await Promise.all([job, shutdown]);
    expect(shutdownFinished).toBe(true);
  });
});
