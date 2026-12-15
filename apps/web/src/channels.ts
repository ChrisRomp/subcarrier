import type { ChannelItem, GuideProgram, TunerItem } from "./api/types.js";

function parseGuideNumberParts(guideNumber: string): [number, number] {
  const [majorRaw, minorRaw] = guideNumber.split(".");
  const major = Number.parseInt(majorRaw ?? "0", 10);
  const minor = minorRaw ? Number.parseInt(minorRaw, 10) : 0;
  return [Number.isNaN(major) ? 0 : major, Number.isNaN(minor) ? 0 : minor];
}

export function compareGuideNumbers(a: string, b: string): number {
  const [aMajor, aMinor] = parseGuideNumberParts(a);
  const [bMajor, bMinor] = parseGuideNumberParts(b);
  if (aMajor !== bMajor) {
    return aMajor - bMajor;
  }
  if (aMinor !== bMinor) {
    return aMinor - bMinor;
  }
  return a.localeCompare(b);
}

export function sortChannelsFavoritesFirst(channels: readonly ChannelItem[]): ChannelItem[] {
  return [...channels].sort((a, b) => {
    if (a.favorite !== b.favorite) {
      return a.favorite ? -1 : 1;
    }
    return compareGuideNumbers(a.guideNumber, b.guideNumber);
  });
}

export interface ChannelFilterOptions {
  query: string;
  favoritesOnly: boolean;
}

export function filterChannels(
  channels: readonly ChannelItem[],
  options: ChannelFilterOptions,
): ChannelItem[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  const filtered = channels.filter((channel) => {
    if (options.favoritesOnly && !channel.favorite) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    const haystack = [
      channel.guideNumber,
      channel.guideName,
      channel.affiliate ?? "",
      channel.current?.title ?? "",
      channel.next?.title ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  return sortChannelsFavoritesFirst(filtered);
}

export function getChannelViewerCount(
  channelId: string,
  tuners: readonly TunerItem[],
): number {
  let total = 0;
  for (const tuner of tuners) {
    if (
      tuner.channelId === channelId &&
      (tuner.state === "leased" || tuner.state === "grace")
    ) {
      total += tuner.viewerCount;
    }
  }
  return total;
}

export function formatProgramTime(
  unixSeconds: number,
  locale?: string,
  timeZone?: string,
): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "";
  }
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(unixSeconds * 1000));
}

export function formatProgramRange(
  program: GuideProgram | null,
  locale?: string,
  timeZone?: string,
): string {
  if (!program) {
    return "";
  }
  const start = formatProgramTime(program.startTime, locale, timeZone);
  const end = formatProgramTime(program.endTime, locale, timeZone);
  if (!start || !end) {
    return start || end;
  }
  return `${start} – ${end}`;
}
