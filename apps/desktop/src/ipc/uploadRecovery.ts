export function isPartialUploadError(error: unknown): error is { started_ids: string[]; message: string } {
  return typeof error === "object" && error !== null
    && "message" in error && typeof error.message === "string"
    && "started_ids" in error && Array.isArray(error.started_ids) && error.started_ids.length > 0
    && error.started_ids.every((id: unknown) => typeof id === "string");
}

// Each service runs one status read at a time. Gaps during that read queue one follow-up.
export function coalesceStatusReads() {
  let reading = false;
  let next: (() => Promise<void>) | undefined;
  return async (read: () => Promise<void>) => {
    next = read;
    if (reading) return;
    reading = true;
    while (next) {
      const refresh = next;
      next = undefined;
      try {
        await refresh();
      } catch {
        // Preserve known state when the service cannot provide a fresh snapshot.
      }
    }
    reading = false;
  };
}

// A start reply can arrive before or after the first progress event. Remember
// only IDs for which this page has not received any event yet.
function uploadRecovery() {
  const unseen = new Set<string>();
  type Start = { seen: Set<string>; missed?: () => Promise<void> };
  const starting = new Set<Start>();
  const readStatus = coalesceStatusReads();

  async function track<T extends string | string[]>(reply: Promise<T>, batchSize?: number): Promise<T> {
    const start: Start = { seen: new Set() };
    starting.add(start);
    let ids: string[] = [];
    try {
      const result = await reply;
      ids = typeof result === "string" ? [result] : result;
      return result;
    } catch (error) {
      if (batchSize && isPartialUploadError(error)) {
        ids = error.started_ids;
        throw { ...error, message: `Started ${ids.length} of ${batchSize} uploads. ${error.message}` };
      }
      throw error;
    } finally {
      starting.delete(start);
      for (const id of ids ?? []) {
        if (!start.seen.has(id)) unseen.add(id);
      }
      if (start.missed && unseen.size) void refresh(start.missed);
    }
  }

  function received(id: string) {
    unseen.delete(id);
    for (const start of starting) start.seen.add(id);
  }

  function refresh(read: () => Promise<void>) {
    for (const start of starting) start.missed = read;
    return readStatus(read);
  }

  return { track, received, unseen, refresh };
}

export const fileRecovery = uploadRecovery();
export const imageRecovery = uploadRecovery();
