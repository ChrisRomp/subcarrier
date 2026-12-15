import type { QualityOption } from "../player/quality.js";

export interface DeviceInfo {
  friendlyName: string;
  modelNumber: string;
  firmwareName: string;
  firmwareVersion: string;
  deviceId: string;
  tunerCount: number;
}

export interface GuideProgram {
  startTime: number;
  endTime: number;
  title: string;
  episodeNumber: string | null;
  episodeTitle: string | null;
  synopsis: string | null;
  originalAirdate: number | null;
  imageUrl: string | null;
  filters: string[];
}

export interface ChannelItem {
  channelId: string;
  guideNumber: string;
  guideName: string;
  affiliate: string | null;
  imageUrl: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  hd: boolean;
  favorite: boolean;
  drm: boolean;
  current: GuideProgram | null;
  next: GuideProgram | null;
}

export type DefaultChannelFilter = "favorites" | "all";

export interface ChannelsResponse {
  device: DeviceInfo | null;
  channels: ChannelItem[];
  defaultChannelFilter: DefaultChannelFilter;
  catalogUpdatedAt: number | null;
  guideUpdatedAt: number | null;
  guideStatus: "ok" | "degraded" | "unavailable" | "unconfigured";
  guideError: string | null;
}

export type TunerState = "idle" | "leased" | "grace" | "external";

export interface TunerItem {
  tunerId: string;
  state: TunerState;
  channelId: string | null;
  channelName: string | null;
  viewerCount: number;
  quality: string | null;
  signalStrengthPercent: number | null;
  signalQualityPercent: number | null;
  symbolQualityPercent: number | null;
}

export interface TunerSummary {
  total: number;
  idle: number;
  leased: number;
  grace: number;
  external: number;
}

export interface TunersResponse {
  tuners: TunerItem[];
  summary: TunerSummary;
}

export type ViewerRole = "controller" | "follower";

export interface WatchSession {
  leaseId: string;
  tunerId: string;
  channelId: string;
  quality?: QualityOption;
  generation: string;
  role: ViewerRole;
  hlsUrl: string;
  token: string;
  heartbeatIntervalMs: number;
  viewerCount: number;
  inGracePeriod?: boolean;
  streamState?: string | null;
}

export type HeartbeatResponse = Omit<WatchSession, "token"> & {
  inGracePeriod: boolean;
  streamState: string | null;
};

export interface LeaveResponse {
  ok: boolean;
  leaseId: string;
}

export interface ApiErrorPayload {
  error?: {
    code?: string;
    message?: string;
  };
}
