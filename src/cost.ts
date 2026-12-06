export interface CostSnapshot {
  request_usd: number | null;
  tasks: Array<{ id: string; total_usd: number }>;
}

export type CostItem = { kind: "request"; usd: number } | { kind: "task"; usd: number; id: string };

const CAPTURE_BYTES = 2 * 1024 * 1024;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const roundUsd = (v: number): number => Math.round(v * 1e9) / 1e9;

/** Use only the upstream total, not a guessed tariff or sum of overlapping breakdown fields. */
export function responseCost(data: unknown, endpoint: string): CostItem | null {
  if (!isObject(data) || !isObject(data.costDollars)) return null;
  const usd = data.costDollars.total;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > 1e6) return null;
  const path = endpoint.split(/[?#]/, 1)[0].replace(/\/$/, "");
  const agent = /^\/agent\/runs(?:\/[^/]+(?:\/(?:cancel|stop))?)?$/.test(path);
  const research = /^\/research\/v1(?:\/[^/]+)?$/.test(path);
  if (agent || research) {
    const id = agent ? data.id : data.researchId;
    if (typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) return null;
    return { kind: "task", id: (agent ? "agent:" : "research:") + id, usd: roundUsd(usd) };
  }
  if (!/^\/(?:search|contents|findSimilar|answer)$/.test(path)) return null;
  return { kind: "request", usd: roundUsd(usd) };
}

export class CostCollector {
  #request: number | null = null;
  #tasks = new Map<string, number>();

  add(item: CostItem | null): void {
    if (!item) return;
    if (item.kind === "request") this.#request = roundUsd((this.#request ?? 0) + item.usd);
    else this.#tasks.set(item.id, Math.max(this.#tasks.get(item.id) ?? 0, item.usd));
  }

  snapshot(): CostSnapshot {
    return { request_usd: this.#request, tasks: [...this.#tasks].map(([id, total_usd]) => ({ id, total_usd })) };
  }
}

/** Observe a bounded amount of JSON/SSE while forwarding the original chunks, without tee/clone buffers. */
export function captureResponseCost(response: Response, endpoint: string, save: (cost: CostSnapshot) => Promise<void>): Response {
  // Lists/replayed events contain historical costs, not a new cost for the list/replay request.
  if (!response.ok || /\/events\/?(?:[?#]|$)/.test(endpoint)) return response;
  let last: CostItem | null = null;
  return observeJsonMessages(response, data => {
    const item = responseCost(data, endpoint);
    if (item && (!last || item.kind === "request" || item.usd >= last.usd)) last = item;
  }, async () => {
    if (!last) return;
    const collector = new CostCollector();
    collector.add(last);
    try { await save(collector.snapshot()); }
    catch { console.error(JSON.stringify({ message: "request cost write failed" })); }
  });
}

/** Forward original bytes. Inspect bounded JSON or complete SSE data frames before releasing them. */
export function observeJsonMessages(response: Response, onMessage: (value: unknown) => void | Promise<void>,
  onEnd?: () => Promise<void>): Response {
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const sse = type.includes("text/event-stream");
  if (!response.body || (!sse && !type.includes("application/json"))) return response;
  const decoder = new TextDecoder();
  let text = "", bytes = 0, skip = false;
  const parse = async (raw: string) => {
    let data: unknown;
    try { data = JSON.parse(raw); } catch { return; }
    await onMessage(data);
  };
  const frames = async (final = false) => {
    while (true) {
      const boundary = /\r\n\r\n|\n\n|\r\r/.exec(text);
      if (!boundary && !final) {
        if (text.length > CAPTURE_BYTES) { text = text.slice(-3); skip = true; }
        return;
      }
      const end = boundary?.index ?? text.length;
      const frame = text.slice(0, end);
      text = boundary ? text.slice(end + boundary[0].length) : "";
      if (!skip && frame.length <= CAPTURE_BYTES) {
        const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (data) await parse(data);
      }
      skip = false;
      if (!boundary) return;
    }
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (sse) { text += decoder.decode(chunk, { stream: true }); await frames(); }
      else if (!skip) {
        bytes += chunk.byteLength;
        if (bytes > CAPTURE_BYTES) { skip = true; text = ""; }
        else text += decoder.decode(chunk, { stream: true });
      }
      controller.enqueue(chunk);
    },
    async flush() {
      text += decoder.decode();
      if (sse) await frames(true); else if (!skip) await parse(text);
      await onEnd?.();
    },
  }));
  return new Response(body, response);
}
