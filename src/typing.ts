export interface TypingIndicator {
  stop(): Promise<void>;
}

export async function startTypingIndicator(input: {
  send(active: boolean): Promise<void>;
  intervalMs?: number;
  onError?(error: Error): void;
}): Promise<TypingIndicator> {
  const intervalMs = input.intervalMs ?? 5000;
  let stopped = false;
  const send = async (active: boolean): Promise<void> => {
    try {
      await input.send(active);
    } catch (error) {
      input.onError?.(error as Error);
    }
  };

  await send(true);
  const timer = setInterval(() => {
    if (!stopped) void send(true);
  }, intervalMs);
  timer.unref?.();

  return {
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await send(false);
    },
  };
}
