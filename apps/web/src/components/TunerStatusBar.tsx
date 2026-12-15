import type { DeviceInfo, TunerSummary } from "../api/types.js";

export interface TunerStatusBarProps {
  device: DeviceInfo | null;
  summary: TunerSummary | null;
  tunerError: string | null;
}

export function TunerStatusBar({ device, summary, tunerError }: TunerStatusBarProps) {
  let statusText = "Checking tuners…";
  let tone: "idle" | "active" | "busy" | "error" = "idle";

  if (tunerError) {
    statusText = "Tuner status unavailable";
    tone = "error";
  } else if (summary) {
    const busyCount = summary.leased + summary.grace + summary.external;
    if (summary.total > 0 && summary.idle === 0) {
      statusText = `All ${summary.total} tuners busy`;
      tone = "busy";
    } else if (busyCount > 0) {
      statusText = `${busyCount} of ${summary.total} tuners in use`;
      tone = "active";
    } else {
      statusText = `${summary.total} ${summary.total === 1 ? "tuner" : "tuners"} ready`;
      tone = "idle";
    }
  }

  return (
    <div className="tuner-status-bar" aria-live="polite">
      {device && (
        <span className="device-name" title={`${device.modelNumber} (${device.firmwareVersion})`}>
          {device.friendlyName}
        </span>
      )}
      <span className={`tuner-pill tuner-pill--${tone}`}>
        <span className="tuner-dot" aria-hidden="true" />
        {statusText}
      </span>
    </div>
  );
}
