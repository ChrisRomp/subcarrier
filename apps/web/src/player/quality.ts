export const QUALITY_OPTIONS = ["720p", "540p", "360p"] as const;

export type QualityOption = (typeof QUALITY_OPTIONS)[number];

export const DEFAULT_QUALITY: QualityOption = "720p";

const QUALITY_OPTION_SET: ReadonlySet<string> = new Set(QUALITY_OPTIONS);

export function isQualityOption(value: unknown): value is QualityOption {
  return typeof value === "string" && QUALITY_OPTION_SET.has(value);
}

const QUALITY_HEIGHT: Record<QualityOption, number> = {
  "720p": 720,
  "540p": 540,
  "360p": 360,
};

export interface HlsLevelLike {
  height?: number;
  name?: string;
  url?: string | string[];
}

export function resolveNativeVariantUrl(
  masterUrl: string,
  quality: QualityOption,
): string {
  const isAbsolute = /^https?:\/\//i.test(masterUrl);
  const base = isAbsolute
    ? new URL(masterUrl)
    : new URL(masterUrl, "http://subcarrier.invalid");
  const resolved = new URL(`${quality}/index.m3u8`, base);
  return isAbsolute
    ? resolved.toString()
    : `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

function getLevelUrls(level: HlsLevelLike): string[] {
  if (!level.url) {
    return [];
  }
  return Array.isArray(level.url) ? level.url : [level.url];
}

export function findHlsLevelIndex(
  levels: readonly HlsLevelLike[],
  quality: QualityOption,
): number {
  const targetHeight = QUALITY_HEIGHT[quality];
  const byHeight = levels.findIndex((level) => level.height === targetHeight);
  if (byHeight !== -1) {
    return byHeight;
  }

  const token = `/${quality}/`;
  const byUrlOrName = levels.findIndex((level) => {
    if (level.name?.toLowerCase().includes(quality)) {
      return true;
    }
    return getLevelUrls(level).some((u) => u.toLowerCase().includes(token));
  });
  return byUrlOrName;
}
