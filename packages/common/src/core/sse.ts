/**
 * The SSE wire format, parsed: a buffered chunk split on `\n\n` frame boundaries, each
 * frame's `data:` payload read as JSON and its `id:` handed on as `lastEventId` for a
 * cursor-based resume. A frame without `data:` is skipped; one whose payload is not JSON
 * is skipped too, so a truncated chunk never ends the stream.
 *
 * Dependency-free so it runs (and is tested) under any runtime.
 */
export interface SSECallbacks {
  /** Once, when the stream is confirmed open. */
  onOpen?: () => void;
  /** Each parsed frame. `lastEventId` is the frame's `id:` value, or null. */
  onEvent: (event: Record<string, unknown>, lastEventId: string | null) => void;
  onError: (err: Error) => void;
  onClose: () => void;
}

export function parseSSEChunk(chunk: string, callbacks: SSECallbacks): void {
  for (const frame of chunk.split("\n\n")) {
    if (!frame.trim()) continue;
    let data = "";
    let lastEventId: string | null = null;
    for (const line of frame.split("\n")) {
      if (line.startsWith("data: ")) data = line.slice(6);
      else if (line.startsWith("id: ")) lastEventId = line.slice(4);
    }
    if (!data) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object")
      callbacks.onEvent(parsed as Record<string, unknown>, lastEventId);
  }
}
