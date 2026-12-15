import { useEffect, useRef, useState } from "react";
import type { ChannelItem, WatchSession } from "../api/types.js";
import { formatProgramRange, formatProgramTime } from "../channels.js";
import {
  createDefaultPlayerAdapter,
  type PlayerAdapter,
  type PlayerAdapterFactory,
} from "../player/adapter.js";
import { QUALITY_OPTIONS, type QualityOption } from "../player/quality.js";

export interface VideoPlayerProps {
  session: WatchSession | null;
  channel: ChannelItem | null;
  quality: QualityOption;
  isTuning: boolean;
  reloadNonce?: number;
  onQualityChange: (quality: QualityOption) => void;
  onStop: () => void;
  onPlaybackError: (message: string) => void;
  playerFactory?: PlayerAdapterFactory;
}

export function VideoPlayer({
  session,
  channel,
  quality,
  isTuning,
  reloadNonce = 0,
  onQualityChange,
  onStop,
  onPlaybackError,
  playerFactory,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const adapterRef = useRef<PlayerAdapter | null>(null);
  const qualityRef = useRef<QualityOption>(quality);
  const activeHlsUrlRef = useRef<string | null>(null);
  const loadedQualityRef = useRef<QualityOption | null>(null);
  const onPlaybackErrorRef = useRef(onPlaybackError);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  qualityRef.current = quality;
  onPlaybackErrorRef.current = onPlaybackError;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }

    const adapter = playerFactory ? playerFactory() : createDefaultPlayerAdapter();
    adapterRef.current = adapter;
    adapter.attach(video, {
      onAutoplayBlocked: () => setAutoplayBlocked(true),
      onPlaying: () => setAutoplayBlocked(false),
      onError: (msg) => onPlaybackErrorRef.current(msg),
    });

    return () => {
      adapter.destroy();
      adapterRef.current = null;
      loadedQualityRef.current = null;
    };
  }, [playerFactory]);

  const activeHlsUrl = session?.hlsUrl ?? null;
  activeHlsUrlRef.current = activeHlsUrl;

  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter) {
      return;
    }

    if (!activeHlsUrl) {
      loadedQualityRef.current = null;
      setAutoplayBlocked(false);
      adapter.stop();
      return;
    }

    const targetQuality = qualityRef.current;
    loadedQualityRef.current = targetQuality;
    setAutoplayBlocked(false);
    void adapter.load(activeHlsUrl, targetQuality);
  }, [activeHlsUrl, reloadNonce]);

  useEffect(() => {
    if (!activeHlsUrlRef.current || loadedQualityRef.current === quality) {
      return;
    }
    loadedQualityRef.current = quality;
    adapterRef.current?.setQuality(quality);
  }, [quality]);

  const handleManualPlay = () => {
    setAutoplayBlocked(false);
    void adapterRef.current?.play();
  };

  const handleJumpToLive = () => {
    void adapterRef.current?.jumpToLive();
  };

  const handlePlaybackRateChange = () => {
    const video = videoRef.current;
    if (video && video.playbackRate !== 1) {
      video.playbackRate = 1;
    }
  };

  const currentProgram = channel?.current ?? null;
  const nextProgram = channel?.next ?? null;
  const isFollower = session?.role === "follower";
  const qualityDisabled = isTuning || isFollower;

  return (
    <section className="player-section" aria-label="Live TV player">
      <div className="video-stage">
        <video
          ref={videoRef}
          className="video-element"
          controls={Boolean(session)}
          controlsList="noplaybackrate"
          playsInline
          onRateChange={handlePlaybackRateChange}
        />

        {!session && !isTuning && (
          <div className="video-overlay video-overlay--idle">
            <p className="video-overlay-title">Select a channel to start watching</p>
            <p className="video-overlay-subtitle">
              Choose any channel from the list to tune a live stream.
            </p>
          </div>
        )}

        {isTuning && (
          <div className="video-overlay" role="status" aria-live="polite">
            <p className="video-overlay-title">Tuning stream…</p>
          </div>
        )}

        {session && autoplayBlocked && !isTuning && (
          <div className="video-overlay">
            <button
              type="button"
              className="play-overlay-button"
              aria-label="Resume playback"
              onClick={handleManualPlay}
            >
              Play
            </button>
            <p className="video-overlay-subtitle">
              Browser blocked autoplay. Click Play to start video.
            </p>
          </div>
        )}
      </div>

      <div className="now-playing-card">
        <div className="now-playing-header">
          <div className="now-playing-title-group">
            {channel ? (
              <>
                <h2 className="now-playing-channel">
                  <span className="now-playing-number">{channel.guideNumber}</span>{" "}
                  <span>{channel.guideName}</span>
                </h2>
                <div className="badge-row">
                  {channel.affiliate && (
                    <span className="badge badge--neutral">{channel.affiliate}</span>
                  )}
                  {channel.favorite && <span className="badge badge--fav">Fav</span>}
                  {channel.hd && <span className="badge badge--hd">HD</span>}
                  {channel.videoCodec && (
                    <span className="badge badge--neutral">{channel.videoCodec}</span>
                  )}
                  {session && (
                    <span className="badge badge--live">
                      {session.viewerCount} watching
                    </span>
                  )}
                  {session && (
                    <span className="badge badge--role">
                      {session.role === "controller" ? "Controller" : "Follower"}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <h2 className="now-playing-channel">No channel selected</h2>
            )}
          </div>

          <div className="player-controls">
            <div className="quality-selector" role="group" aria-label="Video quality">
              {QUALITY_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`quality-btn${quality === option ? " quality-btn--active" : ""}`}
                  aria-pressed={quality === option}
                  disabled={qualityDisabled}
                  title={
                    isFollower
                      ? "Only the session controller can change video quality"
                      : undefined
                  }
                  onClick={() => onQualityChange(option)}
                >
                  {option}
                </button>
              ))}
            </div>

            {session && (
              <>
                <button
                  type="button"
                  className="live-btn"
                  disabled={isTuning}
                  onClick={handleJumpToLive}
                >
                  Jump to live
                </button>
                <button
                  type="button"
                  className="stop-btn"
                  onClick={onStop}
                >
                  Stop watching
                </button>
              </>
            )}
          </div>
        </div>

        {channel && (
          <div className="program-details">
            <div className="program-current">
              <div className="program-current-header">
                <span className="program-label">Now playing</span>
                {currentProgram && (
                  <span className="program-time">{formatProgramRange(currentProgram)}</span>
                )}
              </div>
              <p className="program-title">
                {currentProgram ? currentProgram.title : "Program info unavailable"}
              </p>
              {currentProgram && (currentProgram.episodeNumber || currentProgram.episodeTitle) && (
                <p className="program-episode">
                  {[currentProgram.episodeNumber, currentProgram.episodeTitle]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              {currentProgram?.synopsis && (
                <p className="program-synopsis">{currentProgram.synopsis}</p>
              )}
            </div>

            <div className="program-next">
              {nextProgram ? (
                <p className="program-next-line">
                  <span className="program-label">Up next:</span>{" "}
                  <strong>{nextProgram.title}</strong>{" "}
                  <span className="program-time">
                    at {formatProgramTime(nextProgram.startTime)}
                  </span>
                </p>
              ) : (
                <p className="program-next-line program-next-line--muted">
                  No upcoming program info
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
