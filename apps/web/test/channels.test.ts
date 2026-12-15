import { describe, expect, it } from "vitest";
import {
  filterChannels,
  formatProgramTime,
  getChannelViewerCount,
  sortChannelsFavoritesFirst,
} from "../src/channels.js";
import type { ChannelItem, TunerItem } from "../src/api/types.js";

function makeChannel(overrides: Partial<ChannelItem>): ChannelItem {
  return {
    channelId: "2.1",
    guideNumber: "2.1",
    guideName: "WBBM-HD",
    affiliate: "CBS",
    imageUrl: null,
    videoCodec: "MPEG2",
    audioCodec: "AC3",
    hd: true,
    favorite: false,
    drm: false,
    current: null,
    next: null,
    ...overrides,
  };
}

describe("channels helpers", () => {
  it("places favorite channels first and sorts numerically by guideNumber within each group", () => {
    const input: ChannelItem[] = [
      makeChannel({ channelId: "11.1", guideNumber: "11.1", guideName: "WTTW", favorite: false }),
      makeChannel({ channelId: "7.1", guideNumber: "7.1", guideName: "WLS", favorite: true }),
      makeChannel({ channelId: "2.1", guideNumber: "2.1", guideName: "WBBM", favorite: false }),
      makeChannel({ channelId: "2.2", guideNumber: "2.2", guideName: "StartTV", favorite: true }),
      makeChannel({ channelId: "32.1", guideNumber: "32.1", guideName: "WFLD", favorite: true }),
    ];

    const sorted = sortChannelsFavoritesFirst(input);

    expect(sorted.map((c) => c.guideNumber)).toEqual(["2.2", "7.1", "32.1", "2.1", "11.1"]);
  });

  it("filters channels by guide number, name, affiliate, or current show title", () => {
    const channels: ChannelItem[] = [
      makeChannel({
        channelId: "5.1",
        guideNumber: "5.1",
        guideName: "WMAQ",
        affiliate: "NBC",
        favorite: true,
        current: {
          startTime: 1_700_000_000,
          endTime: 1_700_003_600,
          title: "Evening News",
          episodeNumber: null,
          episodeTitle: null,
          synopsis: null,
          originalAirdate: null,
          imageUrl: null,
          filters: [],
        },
      }),
      makeChannel({
        channelId: "9.1",
        guideNumber: "9.1",
        guideName: "WGN-TV",
        affiliate: "CW",
        favorite: false,
      }),
    ];

    expect(filterChannels(channels, { query: "nbc", favoritesOnly: false }).map((c) => c.channelId)).toEqual(["5.1"]);
    expect(filterChannels(channels, { query: "evening", favoritesOnly: false }).map((c) => c.channelId)).toEqual(["5.1"]);
    expect(filterChannels(channels, { query: "9.1", favoritesOnly: false }).map((c) => c.channelId)).toEqual(["9.1"]);
    expect(filterChannels(channels, { query: "", favoritesOnly: true }).map((c) => c.channelId)).toEqual(["5.1"]);
  });

  it("sums viewer counts for a channel across active tuners", () => {
    const tuners: TunerItem[] = [
      {
        tunerId: "tuner0",
        state: "leased",
        channelId: "5.1",
        channelName: "WMAQ",
        viewerCount: 3,
        quality: null,
        signalStrengthPercent: 90,
        signalQualityPercent: 95,
        symbolQualityPercent: 100,
      },
      {
        tunerId: "tuner1",
        state: "idle",
        channelId: null,
        channelName: null,
        viewerCount: 0,
        quality: null,
        signalStrengthPercent: null,
        signalQualityPercent: null,
        symbolQualityPercent: null,
      },
    ];

    expect(getChannelViewerCount("5.1", tuners)).toBe(3);
    expect(getChannelViewerCount("9.1", tuners)).toBe(0);
  });

  it("formats unix timestamps in seconds to a readable time string", () => {
    const formatted = formatProgramTime(1_700_000_000, "en-US", "UTC");
    expect(formatted).toBe("10:13 PM");
  });
});
