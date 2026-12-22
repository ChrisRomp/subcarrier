import type { QualityOption } from "../player/quality.js";
import type {
  ApiErrorPayload,
  ChannelsResponse,
  HeartbeatResponse,
  LeaveResponse,
  TunersResponse,
  WatchSession,
} from "./types.js";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

export function formatApiError(
  status: number,
  code?: string | null,
  fallbackMessage?: string | null,
): string {
  switch (status) {
    case 409:
      return "All tuners are currently busy. Try again when a tuner is free, or join a channel already playing.";
    case 422:
      return "This channel is DRM-protected and cannot be played in the browser.";
    case 502:
      return "Unable to start the video stream right now. Try selecting the channel again.";
    case 503:
      if (code === "service_unconfigured") {
        return "The TV tuner is currently unavailable because the HDHomeRun device is not configured.";
      }
      if (code === "transcode_unavailable") {
        return "Hardware video transcoding is currently unavailable. Check the server GPU device or transcoding settings and try again.";
      }
      return "The TV tuner is currently unavailable. Check that your HDHomeRun is online and try again.";
    case 401:
      return "Your viewing session ended. Select a channel to start watching again.";
    case 404:
      if (code === "channel_not_found") {
        return "That channel is no longer available. Select another channel.";
      }
      return "Your viewing session ended. Select a channel to start watching again.";
    case 403:
      if (code === "csrf_rejected") {
        return "Request blocked by origin security check. Check your reverse proxy or origin configuration.";
      }
      return "Only the active viewer controlling this tuner can change its channel or quality.";
    default:
      return (
        fallbackMessage?.trim() ||
        "Something went wrong communicating with the server. Please try again."
      );
  }
}

export interface ApiClient {
  getChannels(): Promise<ChannelsResponse>;
  getTuners(): Promise<TunersResponse>;
  startWatch(channelId: string, quality?: QualityOption): Promise<WatchSession>;
  heartbeat(
    leaseId: string,
    token: string,
    options?: { signal?: AbortSignal },
  ): Promise<HeartbeatResponse>;
  changeControllerChannel(
    leaseId: string,
    token: string,
    channelId: string,
    quality?: QualityOption,
  ): Promise<HeartbeatResponse>;
  changeControllerQuality(
    leaseId: string,
    token: string,
    quality: QualityOption,
  ): Promise<HeartbeatResponse>;
  leave(
    leaseId: string,
    token: string,
    options?: { keepalive?: boolean },
  ): Promise<LeaveResponse>;
  switchChannel(
    currentSession: WatchSession | null,
    targetChannelId: string,
    quality?: QualityOption,
  ): Promise<WatchSession>;
}

async function parseErrorResponse(response: Response): Promise<ApiRequestError> {
  let code: string | null = null;
  let serverMessage: string | null = null;
  try {
    const payload = (await response.json()) as ApiErrorPayload;
    code = payload?.error?.code ?? null;
    serverMessage = payload?.error?.message ?? null;
  } catch {
    // Non-JSON error body
  }
  const plainMessage = formatApiError(response.status, code, serverMessage);
  return new ApiRequestError(response.status, code, plainMessage);
}

export function createApiClient(fetchImpl: typeof fetch = fetch): ApiClient {
  async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (err) {
      if (
        init?.signal?.aborted ||
        (err && typeof err === "object" && "name" in err && (err as { name?: unknown }).name === "AbortError")
      ) {
        throw err;
      }
      throw new ApiRequestError(
        0,
        "network_error",
        "Unable to reach the Subcarrier server. Check your connection and try again.",
      );
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return (await response.json()) as T;
  }

  function postJson<T>(
    url: string,
    body: unknown,
    options?: { token?: string; keepalive?: boolean; signal?: AbortSignal },
  ): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (options?.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    return requestJson<T>(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(options?.keepalive ? { keepalive: true } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  }

  const client: ApiClient = {
    getChannels() {
      return requestJson<ChannelsResponse>("/api/channels");
    },

    getTuners() {
      return requestJson<TunersResponse>("/api/tuners");
    },

    startWatch(channelId, quality) {
      return postJson<WatchSession>("/api/watch", {
        channelId,
        ...(quality !== undefined ? { quality } : {}),
      });
    },

    heartbeat(leaseId, token, options) {
      return postJson<HeartbeatResponse>(
        `/api/watch/${encodeURIComponent(leaseId)}/heartbeat`,
        {},
        { token, signal: options?.signal },
      );
    },

    changeControllerChannel(leaseId, token, channelId, quality) {
      return postJson<HeartbeatResponse>(
        `/api/watch/${encodeURIComponent(leaseId)}/channel`,
        {
          channelId,
          ...(quality !== undefined ? { quality } : {}),
        },
        { token },
      );
    },

    changeControllerQuality(leaseId, token, quality) {
      return postJson<HeartbeatResponse>(
        `/api/watch/${encodeURIComponent(leaseId)}/quality`,
        { quality },
        { token },
      );
    },

    leave(leaseId, token, options) {
      return postJson<LeaveResponse>(
        `/api/watch/${encodeURIComponent(leaseId)}/leave`,
        {},
        { token, keepalive: options?.keepalive },
      );
    },

    async switchChannel(currentSession, targetChannelId, quality) {
      if (!currentSession) {
        return client.startWatch(targetChannelId, quality);
      }

      if (currentSession.role === "controller") {
        const updated = await client.changeControllerChannel(
          currentSession.leaseId,
          currentSession.token,
          targetChannelId,
          quality,
        );
        return {
          ...updated,
          token: currentSession.token,
        };
      }

      // The caller leaves the old follower session only after accepting the replacement.
      return postJson<WatchSession>(
        "/api/watch",
        {
          channelId: targetChannelId,
          ...(quality !== undefined ? { quality } : {}),
          replacementLeaseId: currentSession.leaseId,
        },
        { token: currentSession.token },
      );
    },
  };

  return client;
}
