export function isPartialUploadError(error: unknown): error is { started_ids: string[]; message: string } {
  return typeof error === "object" && error !== null
    && "message" in error && typeof error.message === "string"
    && "started_ids" in error && Array.isArray(error.started_ids) && error.started_ids.length > 0
    && error.started_ids.every((id: unknown) => typeof id === "string");
}

// A start reply can arrive before or after the first progress event. Remember
// only IDs for which this page has not received any event yet.
function uploadRecovery() {
  const unseen = new Set<string>();
  type Start = { seen: Set<string>; missed?: () => Promise<void> };
  const starting = new Set<Start>();
  let refreshing = false;
  let queued = false;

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

  async function refresh(read: () => Promise<void>) {
    for (const start of starting) start.missed = read;
    if (refreshing) {
      queued = true;
      return;
    }
    refreshing = true;
    do {
      queued = false;
      try {
        await read();
      } catch {
        // A locked vault or unavailable service can recover on the next refresh.
      }
    } while (queued);
    refreshing = false;
  }

  return { track, received, unseen, refresh };
}

export const fileRecovery = uploadRecovery();
export const imageRecovery = uploadRecovery();
