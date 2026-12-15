import path from "node:path";
import { DEFAULT_HLS_VARIANT, type FsHelpers, type HlsVariant } from "./types.js";

const SAFE_SEGMENT_NAME_RE = /^[a-zA-Z0-9._-]+\.ts$/;

export function extractFirstSegmentName(playlistContent: string): string | null {
  const lines = playlistContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines[0] !== "#EXTM3U") {
    return null;
  }

  let sawExtInf = false;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      sawExtInf = true;
      continue;
    }
    if (sawExtInf && !line.startsWith("#")) {
      return SAFE_SEGMENT_NAME_RE.test(line) ? line : null;
    }
  }

  return null;
}

export async function checkGenerationReady(
  generationDir: string,
  fsHelpers: FsHelpers,
  variants: readonly HlsVariant[] = [DEFAULT_HLS_VARIANT],
): Promise<boolean> {
  if (variants.length === 0) {
    return false;
  }

  let masterContent: string;
  try {
    masterContent = await fsHelpers.readFile(path.join(generationDir, "master.m3u8"), "utf8");
  } catch {
    return false;
  }

  if (!masterContent.includes("#EXTM3U") || !masterContent.includes("#EXT-X-STREAM-INF")) {
    return false;
  }

  for (const variant of variants) {
    if (!masterContent.includes(`${variant}/index.m3u8`)) {
      return false;
    }

    const variantDir = path.join(generationDir, variant);
    let variantPlaylist: string;
    try {
      variantPlaylist = await fsHelpers.readFile(path.join(variantDir, "index.m3u8"), "utf8");
    } catch {
      return false;
    }

    const firstSegment = extractFirstSegmentName(variantPlaylist);
    if (!firstSegment) {
      return false;
    }

    try {
      const stat = await fsHelpers.stat(path.join(variantDir, firstSegment));
      if (!stat.isFile() || stat.size <= 0) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}
