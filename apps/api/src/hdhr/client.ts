import {
  normalizeDiscover,
  normalizeGuide,
  normalizeLineup,
  normalizeStatus,
  type HdhrChannel,
  type HdhrChannelGuide,
  type HdhrDeviceInfo,
  type HdhrTunerStatus,
} from "./types.js";

export type HdhrClientErrorCode =
  | "TIMEOUT"
  | "HTTP_ERROR"
  | "MALFORMED_RESPONSE"
  | "NETWORK_ERROR"
  | "MISSING_DEVICE_AUTH";

export class HdhrClientError extends Error {
  readonly code: HdhrClientErrorCode;
  readonly endpoint: string;
  readonly status?: number;

  constructor(
    code: HdhrClientErrorCode,
    endpoint: string,
    message: string,
    options?: { status?: number },
  ) {
    super(message);
    this.name = "HdhrClientError";
    this.code = code;
    this.endpoint = endpoint;
    this.status = options?.status;
  }
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface HdhrClientOptions {
  baseUrl: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: FetchLike;
  clock?: () => number;
}

export const GUIDE_REQUEST_DURATION_HOURS = 8;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface HdhrClient {
  discover(): Promise<HdhrDeviceInfo>;
  getLineup(): Promise<HdhrChannel[]>;
  getStatus(): Promise<HdhrTunerStatus[]>;
  getGuide(): Promise<HdhrChannelGuide[]>;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

export function createHdhrClient(options: HdhrClientOptions): HdhrClient {
  const baseUrl = stripTrailingSlashes(options.baseUrl);
  const apiBaseUrl = stripTrailingSlashes(
    options.apiBaseUrl ?? "https://api.hdhomerun.com",
  );
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const fetchFn: FetchLike = options.fetch ?? globalThis.fetch;
  const clock = options.clock ?? (() => Date.now());

  async function readBoundedText(
    response: Response,
    signal: AbortSignal,
    endpointLabel: string,
  ): Promise<string> {
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) {
        await response.body?.cancel().catch(() => {});
        throw new HdhrClientError(
          "MALFORMED_RESPONSE",
          endpointLabel,
          `Response from ${endpointLabel} exceeded maximum size limit of ${maxResponseBytes} bytes`,
        );
      }
    }

    if (!response.body) {
      let abortCleanup: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => {
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      });
      abortPromise.catch(() => {});
      try {
        const buffer = await Promise.race([response.arrayBuffer(), abortPromise]);
        if (buffer.byteLength > maxResponseBytes) {
          throw new HdhrClientError(
            "MALFORMED_RESPONSE",
            endpointLabel,
            `Response from ${endpointLabel} exceeded maximum size limit of ${maxResponseBytes} bytes`,
          );
        }
        return new TextDecoder("utf-8").decode(buffer);
      } finally {
        abortCleanup?.();
      }
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    let rejectOnAbort: ((error: unknown) => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    abortPromise.catch(() => {});
    const onAbort = () => {
      rejectOnAbort?.(new DOMException("Aborted", "AbortError"));
      void reader.cancel().catch(() => {});
    };

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      for (;;) {
        const result = await Promise.race([reader.read(), abortPromise]);
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (result.done) {
          break;
        }
        const chunk = result.value;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxResponseBytes) {
          await reader.cancel().catch(() => {});
          throw new HdhrClientError(
            "MALFORMED_RESPONSE",
            endpointLabel,
            `Response from ${endpointLabel} exceeded maximum size limit of ${maxResponseBytes} bytes`,
          );
        }
        chunks.push(chunk);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  async function fetchJson(url: string, endpointLabel: string): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut || isAbortError(error)) {
          throw new HdhrClientError(
            "TIMEOUT",
            endpointLabel,
            `Request to ${endpointLabel} timed out after ${timeoutMs}ms`,
          );
        }
        throw new HdhrClientError(
          "NETWORK_ERROR",
          endpointLabel,
          `Network request to ${endpointLabel} failed`,
        );
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new HdhrClientError(
          "HTTP_ERROR",
          endpointLabel,
          `Request to ${endpointLabel} failed with HTTP ${response.status}`,
          { status: response.status },
        );
      }

      let text: string;
      try {
        text = await readBoundedText(response, controller.signal, endpointLabel);
      } catch (error) {
        if (error instanceof HdhrClientError) {
          throw error;
        }
        if (timedOut || isAbortError(error)) {
          throw new HdhrClientError(
            "TIMEOUT",
            endpointLabel,
            `Request to ${endpointLabel} timed out after ${timeoutMs}ms`,
          );
        }
        throw new HdhrClientError(
          "NETWORK_ERROR",
          endpointLabel,
          `Reading response body from ${endpointLabel} failed`,
        );
      }

      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HdhrClientError(
          "MALFORMED_RESPONSE",
          endpointLabel,
          `Response from ${endpointLabel} was not valid JSON`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchDiscoverWithAuth(): Promise<{
    device: HdhrDeviceInfo;
    deviceAuth: string | null;
  }> {
    const raw = await fetchJson(`${baseUrl}/discover.json`, "/discover.json");
    try {
      return normalizeDiscover(raw);
    } catch {
      throw new HdhrClientError(
        "MALFORMED_RESPONSE",
        "/discover.json",
        "Response from /discover.json did not match expected schema",
      );
    }
  }

  return {
    async discover(): Promise<HdhrDeviceInfo> {
      const { device } = await fetchDiscoverWithAuth();
      return device;
    },

    async getLineup(): Promise<HdhrChannel[]> {
      const raw = await fetchJson(`${baseUrl}/lineup.json`, "/lineup.json");
      try {
        return normalizeLineup(raw);
      } catch {
        throw new HdhrClientError(
          "MALFORMED_RESPONSE",
          "/lineup.json",
          "Response from /lineup.json did not match expected schema",
        );
      }
    },

    async getStatus(): Promise<HdhrTunerStatus[]> {
      const raw = await fetchJson(`${baseUrl}/status.json`, "/status.json");
      try {
        return normalizeStatus(raw);
      } catch {
        throw new HdhrClientError(
          "MALFORMED_RESPONSE",
          "/status.json",
          "Response from /status.json did not match expected schema",
        );
      }
    },

    async getGuide(): Promise<HdhrChannelGuide[]> {
      const { deviceAuth } = await fetchDiscoverWithAuth();
      if (!deviceAuth) {
        throw new HdhrClientError(
          "MISSING_DEVICE_AUTH",
          "/api/guide",
          "Discovery response did not include DeviceAuth required for guide lookup",
        );
      }

      const params = new URLSearchParams({
        DeviceAuth: deviceAuth,
        Duration: String(GUIDE_REQUEST_DURATION_HOURS),
      });
      const guideUrl = `${apiBaseUrl}/api/guide?${params.toString()}`;
      const raw = await fetchJson(guideUrl, "/api/guide");
      try {
        return normalizeGuide(raw, clock());
      } catch {
        throw new HdhrClientError(
          "MALFORMED_RESPONSE",
          "/api/guide",
          "Response from /api/guide did not match expected schema",
        );
      }
    },
  };
}
