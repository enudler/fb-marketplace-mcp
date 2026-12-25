export interface ShutdownOptions {
  /** Run in order; a failing step does not stop the next ones. */
  steps: Array<() => unknown>;
  exit: (code: number) => void;
  timeoutMs?: number;
  log?: (message: string) => void;
}

/** Returns a function that shuts down once and forces the exit if a step hangs. */
export function createShutdown({ steps, exit, timeoutMs = 8000, log = () => {} }: ShutdownOptions): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () =>
    (running ??= (async () => {
      const timer = setTimeout(() => {
        log("shutdown timed out; forcing exit");
        exit(1);
      }, timeoutMs);
      for (const step of steps) {
        try {
          await step();
        } catch (error) {
          log(`shutdown step failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      clearTimeout(timer);
      exit(0);
    })());
}
