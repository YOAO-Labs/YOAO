export interface SceneTrackOrderEntry {
  track_id: string;
  spans?: ReadonlyArray<{ start_frame: number; end_frame: number }>;
}

function firstTrackFrame(entry: SceneTrackOrderEntry): number {
  if (!entry.spans || entry.spans.length === 0) return Number.POSITIVE_INFINITY;
  let minFrame = Number.POSITIVE_INFINITY;
  for (const span of entry.spans) {
    if (span.start_frame < minFrame) minFrame = span.start_frame;
  }
  return minFrame;
}

export function syncStableSceneTrackNumbers(
  registry: Map<string, number>,
  sceneTracks: readonly SceneTrackOrderEntry[] | null | undefined,
  frameTrackIds: readonly string[],
): ReadonlyMap<string, number> {
  if (sceneTracks && sceneTracks.length > 0) {
    const ordered = [...sceneTracks].sort((a, b) => {
      const frameDiff = firstTrackFrame(a) - firstTrackFrame(b);
      return frameDiff !== 0 ? frameDiff : a.track_id.localeCompare(b.track_id);
    });
    for (const entry of ordered) {
      if (entry.track_id && !registry.has(entry.track_id)) {
        registry.set(entry.track_id, registry.size + 1);
      }
    }
  }

  const unseenFrameTracks = Array.from(new Set(frameTrackIds))
    .filter((id) => id.length > 0 && !registry.has(id))
    .sort((a, b) => a.localeCompare(b));

  for (const trackId of unseenFrameTracks) {
    registry.set(trackId, registry.size + 1);
  }

  return registry;
}
