interface ResponseData {
  body: string;
  status: number;
  headers: Record<string, string>;
}

interface PendingResponse {
  response: Promise<ResponseData>;
  invalidated: boolean;
  cacheWrite?: Promise<void>;
}

// Only retain pending work; completed responses belong in the edge cache.
const pendingResponses = new Map<string, PendingResponse>();

export const getCachedResponse = async (
  cacheKey: Request,
  ctx: ExecutionContext,
  createResponse: () => Promise<ResponseData>,
): Promise<Response> => {
  let pending = pendingResponses.get(cacheKey.url);
  if (!pending) {
    const cachedResponse = await caches.default.match(cacheKey);
    if (cachedResponse) {
      return cachedResponse;
    }
    // Another request may have started a fill while the lookup was in flight.
    pending = pendingResponses.get(cacheKey.url);
  }

  if (!pending) {
    const entry: PendingResponse = {
      invalidated: false,
      // Worker streams belong to their request. Share only the serialized
      // body and headers, then construct a fresh Response for each caller.
      response: createResponse(),
    };
    pending = entry;
    pendingResponses.set(cacheKey.url, entry);

    ctx.waitUntil(
      (async () => {
        try {
          const response = await entry.response;
          if (
            response.status >= 200 &&
            response.status < 300 &&
            !entry.invalidated
          ) {
            entry.cacheWrite = caches.default.put(
              cacheKey,
              new Response(response.body, response),
            );
            await entry.cacheWrite;
          }
        } finally {
          if (pendingResponses.get(cacheKey.url) === entry) {
            pendingResponses.delete(cacheKey.url);
          }
        }
      })(),
    );
  }

  const response = await pending.response;
  return new Response(response.body, response);
};

export const invalidateCachedResponse = async (cacheKey: Request) => {
  const pending = pendingResponses.get(cacheKey.url);
  if (pending) {
    pending.invalidated = true;
    pendingResponses.delete(cacheKey.url);
    // An already-started cache write must finish before it can be purged.
    await pending.cacheWrite?.catch(() => {});
  }
  await caches.default.delete(cacheKey);
};
