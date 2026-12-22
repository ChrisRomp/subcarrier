import { z } from "zod";

export const MAX_HDHR_PHYSICAL_TUNERS = 32;

const hdhrBooleanFlagSchema = z
  .union([z.boolean(), z.number().int().min(0).max(1)])
  .nullish()
  .transform((value) => value === true || value === 1);

const optionalTrimmedStringSchema = z
  .string()
  .trim()
  .nullish()
  .transform((value) => (value && value.length > 0 ? value : null));

export const rawDiscoverSchema = z.object({
  FriendlyName: z.string().trim().min(1),
  ModelNumber: z.string().trim().min(1),
  FirmwareName: z.string().trim().min(1),
  FirmwareVersion: z.string().trim().min(1),
  DeviceID: z.string().trim().min(1),
  DeviceAuth: optionalTrimmedStringSchema,
  TunerCount: z
    .coerce.number()
    .min(1)
    .max(MAX_HDHR_PHYSICAL_TUNERS)
    .refine(Number.isSafeInteger),
});

export interface HdhrDeviceInfo {
  friendlyName: string;
  modelNumber: string;
  firmwareName: string;
  firmwareVersion: string;
  deviceId: string;
  tunerCount: number;
}

export function normalizeDiscover(raw: unknown): {
  device: HdhrDeviceInfo;
  deviceAuth: string | null;
} {
  const parsed = rawDiscoverSchema.parse(raw);
  return {
    device: {
      friendlyName: parsed.FriendlyName,
      modelNumber: parsed.ModelNumber,
      firmwareName: parsed.FirmwareName,
      firmwareVersion: parsed.FirmwareVersion,
      deviceId: parsed.DeviceID,
      tunerCount: parsed.TunerCount,
    },
    deviceAuth: parsed.DeviceAuth ?? null,
  };
}

export const rawLineupItemSchema = z.object({
  GuideNumber: z.string().trim().min(1),
  GuideName: z.string().trim().min(1),
  VideoCodec: optionalTrimmedStringSchema,
  AudioCodec: optionalTrimmedStringSchema,
  HD: hdhrBooleanFlagSchema,
  Favorite: hdhrBooleanFlagSchema,
  DRM: hdhrBooleanFlagSchema,
});

export const rawLineupSchema = z.array(rawLineupItemSchema);

export interface HdhrChannel {
  guideNumber: string;
  guideName: string;
  videoCodec: string | null;
  audioCodec: string | null;
  hd: boolean;
  favorite: boolean;
  drm: boolean;
}

export function normalizeLineup(raw: unknown): HdhrChannel[] {
  return rawLineupSchema.parse(raw).map((item) => ({
    guideNumber: item.GuideNumber,
    guideName: item.GuideName,
    videoCodec: item.VideoCodec,
    audioCodec: item.AudioCodec,
    hd: item.HD,
    favorite: item.Favorite,
    drm: item.DRM,
  }));
}

const optionalPercentSchema = z
  .number()
  .min(0)
  .max(100)
  .nullish()
  .transform((value) => (value == null ? null : value));

export const rawStatusItemSchema = z.object({
  Resource: z.string().trim().min(1),
  VctNumber: optionalTrimmedStringSchema,
  VctName: optionalTrimmedStringSchema,
  Frequency: z.number().nonnegative().nullish(),
  SignalStrengthPercent: optionalPercentSchema,
  SignalQualityPercent: optionalPercentSchema,
  SymbolQualityPercent: optionalPercentSchema,
  NetworkRate: z.number().nonnegative().nullish(),
  TargetIP: optionalTrimmedStringSchema,
});

export const rawStatusSchema = z.array(rawStatusItemSchema);

export interface HdhrTunerStatus {
  resource: string;
  busy: boolean;
  channelNumber: string | null;
  channelName: string | null;
  signalStrengthPercent: number | null;
  signalQualityPercent: number | null;
  symbolQualityPercent: number | null;
}

export function normalizeStatus(raw: unknown): HdhrTunerStatus[] {
  return rawStatusSchema.parse(raw).map((item) => {
    const busy = Boolean(
      item.VctNumber !== null ||
        item.TargetIP !== null ||
        (item.Frequency != null && item.Frequency > 0) ||
        (item.NetworkRate != null && item.NetworkRate > 0),
    );
    return {
      resource: item.Resource,
      busy,
      channelNumber: item.VctNumber,
      channelName: item.VctName,
      signalStrengthPercent: item.SignalStrengthPercent,
      signalQualityPercent: item.SignalQualityPercent,
      symbolQualityPercent: item.SymbolQualityPercent,
    };
  });
}

export function sanitizeHdhrImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "img.hdhomerun.com" ||
      parsed.host.toLowerCase() !== "img.hdhomerun.com" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const optionalImageUrlSchema = z
  .unknown()
  .optional()
  .transform((value) => sanitizeHdhrImageUrl(value));

const optionalFilterListSchema = z
  .array(z.unknown())
  .nullish()
  .transform((value) =>
    (value ?? [])
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

export const rawGuideProgramSchema = z.object({
  StartTime: z.number().int().nonnegative(),
  EndTime: z.number().int().nonnegative(),
  Title: z.string().trim().min(1),
  EpisodeNumber: optionalTrimmedStringSchema,
  EpisodeTitle: optionalTrimmedStringSchema,
  Synopsis: optionalTrimmedStringSchema,
  OriginalAirdate: z
    .number()
    .int()
    .nullish()
    .transform((value) => (value == null ? null : value)),
  ImageURL: optionalImageUrlSchema,
  Filter: optionalFilterListSchema,
});

export const rawGuideChannelSchema = z.object({
  GuideNumber: z.string().trim().min(1),
  GuideName: optionalTrimmedStringSchema,
  Affiliate: optionalTrimmedStringSchema,
  ImageURL: optionalImageUrlSchema,
  Guide: z
    .array(z.unknown())
    .nullish()
    .transform((entries) => {
      const parsedPrograms: z.infer<typeof rawGuideProgramSchema>[] = [];
      for (const entry of entries ?? []) {
        const result = rawGuideProgramSchema.safeParse(entry);
        if (result.success) {
          parsedPrograms.push(result.data);
        }
      }
      return parsedPrograms;
    }),
});

export const rawGuideSchema = z.array(rawGuideChannelSchema);

export interface HdhrGuideProgram {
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

export interface HdhrChannelGuide {
  guideNumber: string;
  guideName: string | null;
  affiliate: string | null;
  imageUrl: string | null;
  programs: HdhrGuideProgram[];
  current: HdhrGuideProgram | null;
  next: HdhrGuideProgram | null;
}

export function selectCurrentAndNextPrograms(
  programs: readonly HdhrGuideProgram[],
  nowMs: number,
): { current: HdhrGuideProgram | null; next: HdhrGuideProgram | null } {
  const nowSec = Math.floor(nowMs / 1_000);
  const sorted = [...programs].sort((a, b) => a.startTime - b.startTime);

  const current =
    sorted.find((program) => program.startTime <= nowSec && nowSec < program.endTime) ??
    null;

  const nextStartFloor = current ? current.endTime : nowSec;
  const next =
    sorted.find(
      (program) => program !== current && program.startTime >= nextStartFloor,
    ) ?? null;

  return { current, next };
}

export function normalizeGuide(raw: unknown, nowMs: number): HdhrChannelGuide[] {
  const rawEntries = z.array(z.unknown()).parse(raw);
  const validChannels: z.infer<typeof rawGuideChannelSchema>[] = [];

  for (const entry of rawEntries) {
    const parsed = rawGuideChannelSchema.safeParse(entry);
    if (parsed.success) {
      validChannels.push(parsed.data);
    }
  }

  if (rawEntries.length > 0 && validChannels.length === 0) {
    throw new Error("Guide payload contained no valid channel entries");
  }

  return validChannels.map((channel) => {
    const programs: HdhrGuideProgram[] = channel.Guide.map((program) => ({
      startTime: program.StartTime,
      endTime: program.EndTime,
      title: program.Title,
      episodeNumber: program.EpisodeNumber,
      episodeTitle: program.EpisodeTitle,
      synopsis: program.Synopsis,
      originalAirdate: program.OriginalAirdate,
      imageUrl: program.ImageURL,
      filters: program.Filter,
    })).sort((a, b) => a.startTime - b.startTime);

    const { current, next } = selectCurrentAndNextPrograms(programs, nowMs);

    return {
      guideNumber: channel.GuideNumber,
      guideName: channel.GuideName,
      affiliate: channel.Affiliate,
      imageUrl: channel.ImageURL,
      programs,
      current,
      next,
    };
  });
}
