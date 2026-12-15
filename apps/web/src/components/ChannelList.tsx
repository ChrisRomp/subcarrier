import type { ChannelItem, ChannelsResponse, TunerItem } from "../api/types.js";
import { getChannelViewerCount } from "../channels.js";

export interface ChannelListProps {
  channels: readonly ChannelItem[];
  totalCount: number;
  favoriteCount: number;
  tuners: readonly TunerItem[];
  activeChannelId: string | null;
  searchQuery: string;
  favoritesOnly: boolean;
  isLoading: boolean;
  isTuning: boolean;
  guideStatus?: ChannelsResponse["guideStatus"];
  guideError?: string | null;
  onSearchChange: (query: string) => void;
  onFavoritesOnlyChange: (favoritesOnly: boolean) => void;
  onSelectChannel: (channel: ChannelItem) => void;
}

export function ChannelList({
  channels,
  totalCount,
  favoriteCount,
  tuners,
  activeChannelId,
  searchQuery,
  favoritesOnly,
  isLoading,
  isTuning,
  guideStatus,
  guideError,
  onSearchChange,
  onFavoritesOnlyChange,
  onSelectChannel,
}: ChannelListProps) {
  const showGuideNotice = guideStatus === "degraded" || guideStatus === "unavailable";
  const guideNoticeText =
    guideStatus === "degraded"
      ? "Guide data degraded — some program info may be stale."
      : "Guide data unavailable — channels remain playable.";

  return (
    <aside className="channel-sidebar" aria-label="Channels">
      <div className="channel-controls">
        <div className="channel-filter-tabs" role="group" aria-label="Channel filter">
          <button
            type="button"
            className={`filter-tab${favoritesOnly ? " filter-tab--active" : ""}`}
            aria-pressed={favoritesOnly}
            onClick={() => onFavoritesOnlyChange(true)}
          >
            Favorites ({favoriteCount})
          </button>
          <button
            type="button"
            className={`filter-tab${!favoritesOnly ? " filter-tab--active" : ""}`}
            aria-pressed={!favoritesOnly}
            onClick={() => onFavoritesOnlyChange(false)}
          >
            All ({totalCount})
          </button>
        </div>

        <label className="search-field">
          <span className="sr-only">Search channels</span>
          <input
            type="search"
            className="search-input"
            aria-label="Search channels"
            placeholder="Search channels or shows…"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </label>

        {showGuideNotice && (
          <p
            className="guide-notice"
            role="status"
            title={guideError ?? undefined}
          >
            {guideNoticeText}
          </p>
        )}
      </div>

      {isLoading ? (
        <p className="channel-empty" role="status">
          Loading channels…
        </p>
      ) : channels.length === 0 ? (
        <p className="channel-empty">No matching channels.</p>
      ) : (
        <ul className="channel-list" role="list">
          {channels.map((channel) => {
            const isActive = channel.channelId === activeChannelId;
            const viewerCount = getChannelViewerCount(channel.channelId, tuners);

            return (
              <li key={channel.channelId} className="channel-list-item">
                <button
                  type="button"
                  data-testid="channel-item"
                  className={`channel-button${isActive ? " channel-button--active" : ""}${channel.drm ? " channel-button--drm" : ""}`}
                  aria-current={isActive ? "true" : undefined}
                  disabled={isTuning}
                  onClick={() => onSelectChannel(channel)}
                >
                  <div className="channel-button-top">
                    <span className="channel-identity">
                      <span className="channel-number" data-testid="channel-number">
                        {channel.guideNumber}
                      </span>
                      <span className="channel-name">{channel.guideName}</span>
                      {channel.affiliate && (
                        <span className="channel-affiliate">{channel.affiliate}</span>
                      )}
                    </span>

                    <span className="badge-row">
                      {viewerCount > 0 && (
                        <span className="badge badge--live">{viewerCount} watching</span>
                      )}
                      {channel.favorite && <span className="badge badge--fav">Fav</span>}
                      {channel.hd && <span className="badge badge--hd">HD</span>}
                      {channel.drm && <span className="badge badge--drm">DRM</span>}
                    </span>
                  </div>

                  {channel.current && (
                    <div className="channel-show">{channel.current.title}</div>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
