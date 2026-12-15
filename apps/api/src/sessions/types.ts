export type ViewerRole = "controller" | "follower";

/**
 * Documented HDHomeRun upstream transcode profiles (fallback path;
 * preferred architecture uses client-side 720/540/360 ABR).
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
  readonly quality?: HdhrTranscodeProfile;
}

export interface StreamRetuneRequest {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality?: HdhrTranscodeProfile;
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
  readonly quality?: HdhrTranscodeProfile;
}

export interface LeaseMutationOptions {
  readonly expectedLeaseId?: string;
}

export interface ChangeChannelOptions extends LeaseMutationOptions {
  readonly controllerOnly?: boolean;
}

export interface ViewerSession {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality?: HdhrTranscodeProfile;
  readonly generation: string;
  readonly viewerId: string;
  readonly viewerToken: string;
  readonly role: ViewerRole;
}

export type TuneResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | { readonly ok: false; readonly reason: "busy" | "invalid" | "unavailable" | "stream_error" };

export type ChangeQualityResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | { readonly ok: false; readonly reason: "not_found" | "forbidden" | "invalid" | "stream_error" };

export type ChangeChannelResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "forbidden" | "busy" | "invalid" | "unavailable" | "stream_error";
    };

export type LeaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_found" };

export type HeartbeatResult =
  | { readonly ok: true; readonly session: ViewerSession }
  | { readonly ok: false; readonly reason: "not_found" };

export interface LeaseSnapshot {
  readonly leaseId: string;
  readonly tunerId: string;
  readonly channelId: string;
  readonly quality?: HdhrTranscodeProfile;
  readonly generation: string;
  readonly controllerViewerId: string | null;
  readonly viewerIds: readonly string[];
  readonly inGracePeriod: boolean;
}

export interface BrokerSnapshot {
  readonly tunerIds: readonly string[];
  readonly leases: readonly LeaseSnapshot[];
}
