export type ViewerRole = "controller" | "follower";

export const HLS_VARIANTS = ["720p", "540p", "360p"] as const;

export type HlsVariant = (typeof HLS_VARIANTS)[number];

export const DEFAULT_HLS_VARIANT: HlsVariant = "720p";

const HLS_VARIANT_SET: ReadonlySet<string> = new Set(HLS_VARIANTS);

export function isHlsVariant(value: unknown): value is HlsVariant {
  return typeof value === "string" && HLS_VARIANT_SET.has(value);
}

/**
 * Documented HDHomeRun upstream transcode profiles (device-level config via
 * HDHR_TRANSCODE_PROFILE for HDHomeRun EXTEND tuners).
 */
export const HDHR_TRANSCODE_PROFILES = [
  "heavy",
  "mobile",
  "internet720",
  "internet540",
  "internet480",
  "internet360",
  "internet240",
  "none",
] as const;

export type HdhrTranscodeProfile = (typeof HDHR_TRANSCODE_PROFILES)[number];

const HDHR_TRANSCODE_PROFILE_SET: ReadonlySet<string> = new Set(HDHR_TRANSCODE_PROFILES);

export function isHdhrTranscodeProfile(value: unknown): value is HdhrTranscodeProfile {
  return typeof value === "string" && HDHR_TRANSCODE_PROFILE_SET.has(value);
}

export interface StreamGenerationInfo {
  readonly generation: string;
}

export interface StreamStartRequest {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality?: HlsVariant;
}

export interface StreamRetuneRequest {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality?: HlsVariant;
  readonly previousGeneration: string;
}

export interface StreamStopRequest {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly generation: string;
}

export interface StreamDriver {
  start(request: StreamStartRequest): Promise<StreamGenerationInfo>;
  retune(request: StreamRetuneRequest): Promise<StreamGenerationInfo>;
  stop(request: StreamStopRequest): Promise<void>;
}

export interface BrokerClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type BrokerErrorOperation = "start" | "retune" | "stop" | "external_status" | "sweep";

export interface BrokerErrorContext {
  readonly operation: BrokerErrorOperation;
  readonly leaseId?: string;
  readonly tunerId?: string;
}

export interface TunerBrokerOptions {
  readonly tunerIds: readonly string[];
  readonly driver: StreamDriver;
  readonly clock?: BrokerClock;
  readonly idleGraceMs?: number;
  readonly stopRetryMs?: number;
  readonly heartbeatTimeoutMs?: number;
  /** Maximum live viewers including one slot reserved for replacement (default 64). */
  readonly maxViewers?: number;
  /** Running plus queued public mutations (default 16); excludes heartbeat and cleanup. */
  readonly maxPendingMutations?: number;
  readonly getExternalOccupiedTuners?: () =>
    | ReadonlySet<string>
    | readonly string[]
    | Promise<ReadonlySet<string> | readonly string[]>;
  readonly onError?: (error: unknown, context: BrokerErrorContext) => void | Promise<void>;
  readonly createId?: () => string;
  readonly createToken?: () => string;
}

export interface TuneRequest {
  readonly channelId: string;
  readonly quality?: HlsVariant;
  readonly replacement?: { readonly viewerToken: string; readonly leaseId: string };
}

export interface LeaseMutationOptions {
  readonly expectedLeaseId?: string;
}

export interface StreamMutationOptions extends LeaseMutationOptions {
  /** Skip a change still waiting for the broker; never interrupt an active retune. */
  readonly isAbandoned?: () => boolean;
}

export interface ChangeChannelOptions extends StreamMutationOptions {
  readonly controllerOnly?: boolean;
  readonly quality?: HlsVariant;
}

export interface ViewerSession {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality: HlsVariant;
  readonly generation: string;
  readonly viewerId: string;
  readonly viewerToken: string;
  readonly role: ViewerRole;
}

export type TuneResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | {
      readonly ok: false;
      readonly reason:
        | "overloaded"
        | "viewer_limit"
        | "not_found"
        | "busy"
        | "invalid"
        | "unavailable"
        | "stream_error"
        | "transcode_unavailable";
    };

export type ChangeQualityResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | {
      readonly ok: false;
      readonly reason:
        | "overloaded"
        | "cancelled"
        | "not_found"
        | "forbidden"
        | "invalid"
        | "stream_error"
        | "transcode_unavailable";
    };

export type ChangeChannelResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | {
      readonly ok: false;
      readonly reason:
        | "overloaded"
        | "cancelled"
        | "not_found"
        | "forbidden"
        | "busy"
        | "invalid"
        | "unavailable"
        | "stream_error"
        | "transcode_unavailable";
    };

export type LeaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_found" | "overloaded" };

export type HeartbeatResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | { readonly ok: false; readonly reason: "not_found" };

export interface LeaseSnapshot {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality: HlsVariant;
  readonly generation: string;
  readonly controllerViewerId: string | null;
  readonly viewerIds: readonly string[];
  readonly inGracePeriod: boolean;
}

export interface BrokerSnapshot {
  readonly tunerIds: readonly string[];
  readonly leases: readonly LeaseSnapshot[];
}
