import { randomBytes, randomUUID } from "node:crypto";
import {
  DEFAULT_HLS_VARIANT,
  isHlsVariant,
  type BrokerClock,
  type BrokerErrorContext,
  type BrokerSnapshot,
  type ChangeChannelOptions,
  type ChangeChannelResult,
  type ChangeQualityResult,
  type HeartbeatResult,
  type HlsVariant,
  type LeaseMutationOptions,
  type LeaveResult,
  type StreamDriver,
  type StreamMutationOptions,
  type TunerBrokerOptions,
  type TuneRequest,
  type TuneResult,
  type ViewerRole,
  type ViewerSession,
} from "./types.js";

const DEFAULT_IDLE_GRACE_MS = 5_000;
const MIN_STOP_RETRY_MS = 1_000;
const MAX_STOP_RETRY_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_VIEWERS = 64;
const DEFAULT_MAX_PENDING_MUTATIONS = 16;
const CHANNEL_ID_PATTERN = /^\d+(?:\.\d+)?$/;

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizeChannelId(raw: string): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return CHANNEL_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

const DEFAULT_CLOCK: BrokerClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface InternalViewer {
  readonly viewerId: string;
  readonly viewerToken: string;
  readonly joinedAt: number;
  lastHeartbeatAt: number;
  leaseId: string;
}

interface InternalLease {
  readonly leaseId: string;
  readonly tunerId: string;
  channelId: string;
  quality: HlsVariant;
  generation: string;
  controllerViewerId: string | null;
  readonly viewerIds: string[];
  graceTimerHandle: unknown;
  graceGeneration: number;
  stopPending: boolean;
  stopRetryAttempts: number;
}

export class TunerBroker {
  private tunerIds: string[];
  private readonly driver: StreamDriver;
  private readonly clock: BrokerClock;
  private readonly idleGraceMs: number;
  private readonly stopRetryMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxViewers: number;
  private readonly maxPendingMutations: number;
  private readonly getExternalOccupiedTuners?: TunerBrokerOptions["getExternalOccupiedTuners"];
  private readonly onError?: TunerBrokerOptions["onError"];
  private externalOccupiedTuners = new Set<string>();
  private readonly createId: () => string;
  private readonly createToken: () => string;

  private readonly leases = new Map<string, InternalLease>();
  private readonly viewersByToken = new Map<string, InternalViewer>();
  private readonly viewersById = new Map<string, InternalViewer>();
  private expiryTimerHandle: unknown;
  private queuedSweeps = 0;
  private disposed = false;
  private mutationQueue: Promise<void> = Promise.resolve();
  private pendingMutations = 0;
  private readonly pendingQualityTokens = new Set<string>();

  constructor(options: TunerBrokerOptions) {
    this.tunerIds = [...new Set(options.tunerIds)];
    this.driver = options.driver;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    const rawIdleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    this.idleGraceMs =
      Number.isFinite(rawIdleGraceMs) && rawIdleGraceMs >= 0
        ? rawIdleGraceMs
        : DEFAULT_IDLE_GRACE_MS;
    const rawStopRetryMs = options.stopRetryMs ?? this.idleGraceMs;
    this.stopRetryMs =
      Number.isFinite(rawStopRetryMs) && rawStopRetryMs >= MIN_STOP_RETRY_MS
        ? rawStopRetryMs
        : MIN_STOP_RETRY_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.maxViewers = positiveLimit(options.maxViewers, DEFAULT_MAX_VIEWERS);
    this.maxPendingMutations = positiveLimit(
      options.maxPendingMutations,
      DEFAULT_MAX_PENDING_MUTATIONS,
    );
    this.getExternalOccupiedTuners = options.getExternalOccupiedTuners;
    this.onError = options.onError;
    this.createId = options.createId ?? (() => randomUUID());
    this.createToken = options.createToken ?? (() => randomBytes(24).toString("base64url"));
  }

  setTunerIds(tunerIds: readonly string[]): void {
    this.tunerIds = [...new Set(tunerIds)];
  }

  setExternalOccupiedTuners(tunerIds: Iterable<string>): void {
    this.externalOccupiedTuners = new Set(tunerIds);
  }

  tune(request: TuneRequest): Promise<TuneResult> {
    const channelId = normalizeChannelId(request.channelId);
    if (channelId === undefined) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    if (request.quality !== undefined && !isHlsVariant(request.quality)) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    const quality: HlsVariant = request.quality ?? DEFAULT_HLS_VARIANT;

    return this.enqueuePublic<TuneResult>(async () => {
      this.pruneExpiredViewers();
      const replacement = request.replacement;
      if (replacement && this.viewersByToken.get(replacement.viewerToken)?.leaseId !== replacement.leaseId) {
        return { ok: false, reason: "not_found" };
      }
      // A replacement may briefly overlap the original viewer until the player
      // commits the new session. Keep one slot free for this without exceeding the cap.
      const limit = replacement ? this.maxViewers : Math.max(1, this.maxViewers - 1);
      if (this.viewersByToken.size >= limit) {
        return { ok: false, reason: "viewer_limit" };
      }
      const existing = this.findLeaseByChannel(channelId);
      if (existing) {
        const now = this.clock.now();
        const viewerId = this.createId();
        const viewerToken = this.createToken();
        const viewer: InternalViewer = {
          viewerId,
          viewerToken,
          joinedAt: now,
          lastHeartbeatAt: now,
          leaseId: existing.leaseId,
        };
        const role = this.attachViewerToLease(viewer, existing);
        this.viewersByToken.set(viewerToken, viewer);
        this.viewersById.set(viewerId, viewer);
        this.rescheduleHeartbeatSweep();

        return {
          ok: true,
          session: this.toViewerSession(existing, viewer, role),
        };
      }

      const tunerLookup = await this.findFreeTuner();
      if (!tunerLookup.ok) {
        return { ok: false, reason: tunerLookup.reason };
      }
      const { tunerId } = tunerLookup;

      const leaseId = this.createId();
      let generation: string;
      try {
        const started = await this.driver.start({
          leaseId,
          tunerId,
          channelId,
          quality,
        });
        generation = started.generation;
      } catch (error) {
        this.reportError(error, { operation: "start", leaseId, tunerId });
        return {
          ok: false,
          reason:
            error instanceof Error && error.name === "TranscodeUnavailableError"
              ? "transcode_unavailable"
              : "stream_error",
        };
      }

      const now = this.clock.now();
      const viewerId = this.createId();
      const viewerToken = this.createToken();

      const lease: InternalLease = {
        leaseId,
        tunerId,
        channelId,
        quality,
        generation,
        controllerViewerId: viewerId,
        viewerIds: [viewerId],
        graceTimerHandle: undefined,
        graceGeneration: 0,
        stopPending: false,
        stopRetryAttempts: 0,
      };

      const viewer: InternalViewer = {
        viewerId,
        viewerToken,
        joinedAt: now,
        lastHeartbeatAt: now,
        leaseId,
      };

      this.leases.set(leaseId, lease);
      this.viewersByToken.set(viewerToken, viewer);
      this.viewersById.set(viewerId, viewer);
      this.rescheduleHeartbeatSweep();

      return {
        ok: true,
        session: this.toViewerSession(lease, viewer, "controller"),
      };
    });
  }

  changeChannel(
    viewerToken: string,
    rawChannelId: string,
    options?: ChangeChannelOptions,
  ): Promise<ChangeChannelResult> {
    const channelId = normalizeChannelId(rawChannelId);
    if (channelId === undefined) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    if (options?.quality !== undefined && !isHlsVariant(options.quality)) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    return this.enqueuePublic<ChangeChannelResult>(async () => {
      if (options?.isAbandoned?.()) return { ok: false, reason: "cancelled" };
      this.pruneExpiredViewers();
      const viewer = this.viewersByToken.get(viewerToken);
      if (!viewer) {
        return { ok: false, reason: "not_found" };
      }
      const lease = this.leases.get(viewer.leaseId);
      if (!lease) {
        return { ok: false, reason: "not_found" };
      }
      if (options?.expectedLeaseId !== undefined && lease.leaseId !== options.expectedLeaseId) {
        return { ok: false, reason: "not_found" };
      }
      const isController = lease.controllerViewerId === viewer.viewerId;
      if (options?.controllerOnly === true && !isController) {
        return { ok: false, reason: "forbidden" };
      }

      viewer.lastHeartbeatAt = this.clock.now();
      this.rescheduleHeartbeatSweep();

      const sameChannel = lease.channelId === channelId;
      const requestedQualityChange =
        isController && options?.quality !== undefined && options.quality !== lease.quality;
      if (sameChannel && !requestedQualityChange) {
        const role: ViewerRole = isController ? "controller" : "follower";
        return { ok: true, session: this.toViewerSession(lease, viewer, role) };
      }

      if (!sameChannel) {
        const destination = this.findLeaseByChannel(channelId);
        if (destination && destination !== lease) {
          this.detachViewerFromLease(viewer, lease);
          const role = this.attachViewerToLease(viewer, destination);
          return { ok: true, session: this.toViewerSession(destination, viewer, role) };
        }
      }

      if (!isController) {
        const tunerLookup = await this.findFreeTuner();
        if (this.isViewerExpired(viewer, this.clock.now())) {
          this.pruneExpiredViewers();
          return { ok: false, reason: "not_found" };
        }
        if (!tunerLookup.ok) {
          return { ok: false, reason: tunerLookup.reason };
        }
        const { tunerId } = tunerLookup;
        const targetQuality: HlsVariant = options?.quality ?? DEFAULT_HLS_VARIANT;

        const newLeaseId = this.createId();
        let generation: string;
        try {
          const started = await this.driver.start({
            leaseId: newLeaseId,
            tunerId,
            channelId,
            quality: targetQuality,
          });
          generation = started.generation;
        } catch (error) {
          this.reportError(error, { operation: "start", leaseId: newLeaseId, tunerId });
          return {
            ok: false,
            reason:
              error instanceof Error && error.name === "TranscodeUnavailableError"
                ? "transcode_unavailable"
                : "stream_error",
          };
        }

        if (this.isViewerExpired(viewer, this.clock.now())) {
          this.pruneExpiredViewers();
          await this.reclaimStartedDestination(
            newLeaseId,
            tunerId,
            channelId,
            targetQuality,
            generation,
          );
          return { ok: false, reason: "not_found" };
        }

        this.detachViewerFromLease(viewer, lease);
        const newLease: InternalLease = {
          leaseId: newLeaseId,
          tunerId,
          channelId,
          quality: targetQuality,
          generation,
          controllerViewerId: viewer.viewerId,
          viewerIds: [viewer.viewerId],
          graceTimerHandle: undefined,
          graceGeneration: 0,
          stopPending: false,
          stopRetryAttempts: 0,
        };
        viewer.leaseId = newLeaseId;
        this.leases.set(newLeaseId, newLease);

        return {
          ok: true,
          session: this.toViewerSession(newLease, viewer, "controller"),
        };
      }

      const targetQuality: HlsVariant = options?.quality ?? lease.quality;
      let generation: string;
      try {
        const retuned = await this.driver.retune({
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
          channelId,
          quality: targetQuality,
          previousGeneration: lease.generation,
        });
        generation = retuned.generation;
      } catch (error) {
        this.reportError(error, {
          operation: "retune",
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
        });
        await this.cleanupLease(lease);
        return {
          ok: false,
          reason:
            error instanceof Error && error.name === "TranscodeUnavailableError"
              ? "transcode_unavailable"
              : "stream_error",
        };
      }

      lease.channelId = channelId;
      lease.quality = targetQuality;
      lease.generation = generation;
      if (this.isViewerExpired(viewer, this.clock.now())) {
        this.pruneExpiredViewers();
        return { ok: false, reason: "not_found" };
      }

      return {
        ok: true,
        session: this.toViewerSession(lease, viewer, "controller"),
      };
    }, options?.quality !== undefined ? viewerToken : undefined);
  }

  leave(viewerToken: string, options?: LeaseMutationOptions): Promise<LeaveResult> {
    return this.enqueuePublic<LeaveResult>(async () => {
      this.pruneExpiredViewers();
      const viewer = this.viewersByToken.get(viewerToken);
      if (!viewer) {
        return { ok: false, reason: "not_found" };
      }
      if (options?.expectedLeaseId !== undefined && viewer.leaseId !== options.expectedLeaseId) {
        return { ok: false, reason: "not_found" };
      }
      const lease = this.leases.get(viewer.leaseId);
      this.viewersByToken.delete(viewerToken);
      this.viewersById.delete(viewer.viewerId);

      if (lease) {
        this.detachViewerFromLease(viewer, lease);
      }
      this.rescheduleHeartbeatSweep();

      return { ok: true };
    });
  }

  heartbeat(viewerToken: string, options?: LeaseMutationOptions): Promise<HeartbeatResult> {
    const viewer = this.viewersByToken.get(viewerToken);
    if (!viewer) {
      return Promise.resolve({ ok: false, reason: "not_found" });
    }
    const now = this.clock.now();
    if (this.isViewerExpired(viewer, now)) {
      return Promise.resolve({ ok: false, reason: "not_found" });
    }
    const lease = this.leases.get(viewer.leaseId);
    if (!lease) {
      return Promise.resolve({ ok: false, reason: "not_found" });
    }
    if (options?.expectedLeaseId !== undefined && lease.leaseId !== options.expectedLeaseId) {
      return Promise.resolve({ ok: false, reason: "not_found" });
    }

    viewer.lastHeartbeatAt = now;
    this.rescheduleHeartbeatSweep();

    const role = this.getEffectiveRole(lease, viewer.viewerId, now);
    return Promise.resolve({
      ok: true,
      session: this.toViewerSession(lease, viewer, role),
    });
  }

  sweepExpiredViewers(): Promise<void> {
    this.queuedSweeps += 1;
    return this.enqueue(async () => {
      this.queuedSweeps -= 1;
      this.pruneExpiredViewers();
    });
  }

  handleStreamExit(leaseId: string, generation: string): Promise<void> {
    return this.enqueue(async () => {
      const lease = this.leases.get(leaseId);
      if (!lease || lease.generation !== generation) {
        return;
      }
      await this.cleanupLease(lease);
    });
  }

  handleConfirmedStop(leaseId: string, generationId: string): Promise<void> {
    return this.enqueue(async () => {
      const lease = this.leases.get(leaseId);
      if (
        !lease ||
        lease.generation !== generationId ||
        !lease.stopPending ||
        lease.viewerIds.length > 0
      ) {
        return;
      }
      this.cancelGraceStop(lease);
      this.leases.delete(leaseId);
    });
  }

  changeQuality(
    viewerToken: string,
    quality: HlsVariant,
    options?: StreamMutationOptions,
  ): Promise<ChangeQualityResult> {
    if (!isHlsVariant(quality)) {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    return this.enqueuePublic<ChangeQualityResult>(async () => {
      if (options?.isAbandoned?.()) return { ok: false, reason: "cancelled" };
      this.pruneExpiredViewers();
      const viewer = this.viewersByToken.get(viewerToken);
      if (!viewer) {
        return { ok: false, reason: "not_found" };
      }
      const lease = this.leases.get(viewer.leaseId);
      if (!lease) {
        return { ok: false, reason: "not_found" };
      }
      if (options?.expectedLeaseId !== undefined && lease.leaseId !== options.expectedLeaseId) {
        return { ok: false, reason: "not_found" };
      }
      if (lease.controllerViewerId !== viewer.viewerId) {
        return { ok: false, reason: "forbidden" };
      }

      viewer.lastHeartbeatAt = this.clock.now();
      this.rescheduleHeartbeatSweep();

      if (lease.quality === quality) {
        return {
          ok: true,
          session: this.toViewerSession(lease, viewer, "controller"),
        };
      }

      let generation: string;
      try {
        const retuned = await this.driver.retune({
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
          channelId: lease.channelId,
          quality,
          previousGeneration: lease.generation,
        });
        generation = retuned.generation;
      } catch (error) {
        this.reportError(error, {
          operation: "retune",
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
        });
        await this.cleanupLease(lease);
        return {
          ok: false,
          reason:
            error instanceof Error && error.name === "TranscodeUnavailableError"
              ? "transcode_unavailable"
              : "stream_error",
        };
      }

      lease.quality = quality;
      lease.generation = generation;
      if (this.isViewerExpired(viewer, this.clock.now())) {
        this.pruneExpiredViewers();
        return { ok: false, reason: "not_found" };
      }

      return {
        ok: true,
        session: this.toViewerSession(lease, viewer, "controller"),
      };
    }, viewerToken);
  }

  getSession(viewerToken: string): ViewerSession | undefined {
    const viewer = this.viewersByToken.get(viewerToken);
    if (!viewer) {
      return undefined;
    }
    const now = this.clock.now();
    if (this.isViewerExpired(viewer, now)) {
      return undefined;
    }
    const lease = this.leases.get(viewer.leaseId);
    if (!lease) {
      return undefined;
    }
    const role = this.getEffectiveRole(lease, viewer.viewerId, now);
    return this.toViewerSession(lease, viewer, role);
  }

  getSnapshot(): BrokerSnapshot {
    const now = this.clock.now();
    return {
      tunerIds: [...this.tunerIds],
      leases: [...this.leases.values()].map((lease) => {
        const liveViewerIds = this.getLiveViewerIds(lease, now);
        return {
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
          channelId: lease.channelId,
          quality: lease.quality,
          generation: lease.generation,
          controllerViewerId: this.getEffectiveControllerId(lease, liveViewerIds),
          viewerIds: liveViewerIds,
          inGracePeriod: liveViewerIds.length === 0,
        };
      }),
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.expiryTimerHandle !== undefined) {
      this.clock.clearTimeout(this.expiryTimerHandle);
      this.expiryTimerHandle = undefined;
    }
    for (const lease of this.leases.values()) {
      this.cancelGraceStop(lease);
    }
  }

  // Reserve before chaining any work. Internal sweeps and stream cleanup use enqueue directly.
  private enqueuePublic<T>(
    task: () => Promise<T>,
    qualityViewerToken?: string,
  ): Promise<T | { ok: false; reason: "overloaded" }> {
    if (
      this.pendingMutations >= this.maxPendingMutations ||
      (qualityViewerToken !== undefined && this.pendingQualityTokens.has(qualityViewerToken))
    ) {
      return Promise.resolve({ ok: false, reason: "overloaded" });
    }
    this.pendingMutations += 1;
    if (qualityViewerToken !== undefined) {
      this.pendingQualityTokens.add(qualityViewerToken);
    }
    return this.enqueue(task).finally(() => {
      this.pendingMutations -= 1;
      if (qualityViewerToken !== undefined) {
        this.pendingQualityTokens.delete(qualityViewerToken);
      }
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isViewerExpired(viewer: InternalViewer, now: number): boolean {
    return now - viewer.lastHeartbeatAt >= this.heartbeatTimeoutMs;
  }

  private getLiveViewerIds(lease: InternalLease, now: number): string[] {
    return lease.viewerIds.filter((viewerId) => {
      const viewer = this.viewersById.get(viewerId);
      return viewer !== undefined && !this.isViewerExpired(viewer, now);
    });
  }

  private getEffectiveControllerId(
    lease: InternalLease,
    liveViewerIds: readonly string[],
  ): string | null {
    if (lease.controllerViewerId !== null && liveViewerIds.includes(lease.controllerViewerId)) {
      return lease.controllerViewerId;
    }
    return liveViewerIds[0] ?? null;
  }

  private getEffectiveRole(lease: InternalLease, viewerId: string, now: number): ViewerRole {
    const liveViewerIds = this.getLiveViewerIds(lease, now);
    const controllerId = this.getEffectiveControllerId(lease, liveViewerIds);
    return controllerId === viewerId ? "controller" : "follower";
  }

  private pruneExpiredViewers(): void {
    const now = this.clock.now();
    const expired: InternalViewer[] = [];
    for (const viewer of this.viewersByToken.values()) {
      if (this.isViewerExpired(viewer, now)) {
        expired.push(viewer);
      }
    }
    for (const viewer of expired) {
      this.viewersByToken.delete(viewer.viewerToken);
      this.viewersById.delete(viewer.viewerId);
      const lease = this.leases.get(viewer.leaseId);
      if (lease) {
        this.detachViewerFromLease(viewer, lease);
      }
    }
    this.rescheduleHeartbeatSweep();
  }

  private rescheduleHeartbeatSweep(): void {
    if (this.expiryTimerHandle !== undefined) {
      this.clock.clearTimeout(this.expiryTimerHandle);
      this.expiryTimerHandle = undefined;
    }
    // A queued sweep will check current deadlines and rearm the timer when it runs.
    if (this.queuedSweeps > 0) {
      return;
    }
    let earliestDeadline: number | undefined;
    for (const viewer of this.viewersByToken.values()) {
      const deadline = viewer.lastHeartbeatAt + this.heartbeatTimeoutMs;
      if (earliestDeadline === undefined || deadline < earliestDeadline) {
        earliestDeadline = deadline;
      }
    }
    if (earliestDeadline === undefined || this.disposed) {
      return;
    }
    const delayMs = Math.max(0, earliestDeadline - this.clock.now());
    this.expiryTimerHandle = this.clock.setTimeout(() => {
      this.expiryTimerHandle = undefined;
      void this.sweepExpiredViewers().catch((error) => {
        this.reportError(error, { operation: "sweep" });
      });
    }, delayMs);
  }

  private attachViewerToLease(viewer: InternalViewer, lease: InternalLease): ViewerRole {
    this.cancelGraceStop(lease);
    viewer.leaseId = lease.leaseId;
    lease.viewerIds.push(viewer.viewerId);
    const role: ViewerRole = lease.controllerViewerId === null ? "controller" : "follower";
    if (role === "controller") {
      lease.controllerViewerId = viewer.viewerId;
    }
    return role;
  }

  private detachViewerFromLease(viewer: InternalViewer, lease: InternalLease): void {
    const idx = lease.viewerIds.indexOf(viewer.viewerId);
    if (idx !== -1) {
      lease.viewerIds.splice(idx, 1);
    }
    if (lease.controllerViewerId === viewer.viewerId) {
      lease.controllerViewerId = lease.viewerIds[0] ?? null;
    }
    if (lease.viewerIds.length === 0) {
      this.scheduleGraceStop(lease);
    }
  }

  private async cleanupLease(lease: InternalLease): Promise<void> {
    this.cancelGraceStop(lease);
    for (const viewerId of lease.viewerIds) {
      const viewer = this.viewersById.get(viewerId);
      if (viewer) {
        this.viewersById.delete(viewer.viewerId);
        this.viewersByToken.delete(viewer.viewerToken);
      }
    }
    lease.viewerIds.length = 0;
    lease.controllerViewerId = null;
    lease.stopPending = true;
    this.rescheduleHeartbeatSweep();

    try {
      await this.driver.stop({
        leaseId: lease.leaseId,
        tunerId: lease.tunerId,
        generation: lease.generation,
      });
    } catch (error) {
      this.reportError(error, {
        operation: "stop",
        leaseId: lease.leaseId,
        tunerId: lease.tunerId,
      });
      if (this.leases.get(lease.leaseId) === lease && lease.viewerIds.length === 0) {
        this.scheduleStopRetry(lease);
      }
      return;
    }

    if (this.leases.get(lease.leaseId) === lease) {
      this.leases.delete(lease.leaseId);
    }
  }

  private scheduleStopRetry(lease: InternalLease): void {
    const attempt = lease.stopRetryAttempts;
    lease.stopRetryAttempts = attempt + 1;
    const delayMs = Math.min(MAX_STOP_RETRY_MS, this.stopRetryMs * 2 ** Math.min(attempt, 10));
    this.scheduleGraceStop(lease, delayMs);
  }

  private scheduleGraceStop(lease: InternalLease, delayMs = this.idleGraceMs): void {
    this.cancelGraceStop(lease);
    if (this.disposed) {
      return;
    }
    const graceGeneration = lease.graceGeneration;
    lease.graceTimerHandle = this.clock.setTimeout(() => {
      lease.graceTimerHandle = undefined;
      void this.stopLeaseIfEmpty(lease.leaseId, graceGeneration).catch((error) => {
        this.reportError(error, {
          operation: "stop",
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
        });
      });
    }, delayMs);
  }

  private cancelGraceStop(lease: InternalLease): void {
    lease.graceGeneration += 1;
    if (lease.graceTimerHandle !== undefined) {
      this.clock.clearTimeout(lease.graceTimerHandle);
      lease.graceTimerHandle = undefined;
    }
  }

  private async reclaimStartedDestination(
    leaseId: string,
    tunerId: string,
    channelId: string,
    quality: HlsVariant,
    generation: string,
  ): Promise<void> {
    try {
      await this.driver.stop({
        leaseId,
        tunerId,
        generation,
      });
    } catch (error) {
      this.reportError(error, {
        operation: "stop",
        leaseId,
        tunerId,
      });
      const orphanLease: InternalLease = {
        leaseId,
        tunerId,
        channelId,
        quality,
        generation,
        controllerViewerId: null,
        viewerIds: [],
        graceTimerHandle: undefined,
        graceGeneration: 0,
        stopPending: true,
        stopRetryAttempts: 0,
      };
      this.leases.set(leaseId, orphanLease);
      this.scheduleStopRetry(orphanLease);
    }
  }

  private stopLeaseIfEmpty(leaseId: string, expectedGraceGeneration: number): Promise<void> {
    return this.enqueue(async () => {
      const lease = this.leases.get(leaseId);
      if (
        !lease ||
        lease.viewerIds.length > 0 ||
        lease.graceGeneration !== expectedGraceGeneration
      ) {
        return;
      }
      this.cancelGraceStop(lease);
      lease.stopPending = true;
      try {
        await this.driver.stop({
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
          generation: lease.generation,
        });
      } catch (error) {
        this.reportError(error, {
          operation: "stop",
          leaseId: lease.leaseId,
          tunerId: lease.tunerId,
        });
        if (this.leases.get(leaseId) === lease && lease.viewerIds.length === 0) {
          this.scheduleStopRetry(lease);
        }
        return;
      }
      if (this.leases.get(leaseId) === lease) {
        this.leases.delete(leaseId);
      }
    });
  }

  private reportError(error: unknown, context: BrokerErrorContext): void {
    if (!this.onError) {
      return;
    }
    try {
      const result = this.onError(error, context);
      void Promise.resolve(result).catch(() => {
        // Never allow async error reporter failures to emit unhandled rejections
      });
    } catch {
      // Never allow error reporter failures to break broker control flow or emit unhandled rejections
    }
  }

  private findLeaseByChannel(channelId: string): InternalLease | undefined {
    for (const lease of this.leases.values()) {
      if (!lease.stopPending && lease.channelId === channelId) {
        return lease;
      }
    }
    return undefined;
  }

  private async findFreeTuner(): Promise<
    | { readonly ok: true; readonly tunerId: string }
    | { readonly ok: false; readonly reason: "busy" | "unavailable" | "stream_error" }
  > {
    const brokerLeased = new Set<string>();
    for (const lease of this.leases.values()) {
      brokerLeased.add(lease.tunerId);
    }

    const external = new Set<string>();
    for (const tunerId of this.externalOccupiedTuners) {
      if (!brokerLeased.has(tunerId)) {
        external.add(tunerId);
      }
    }
    if (this.getExternalOccupiedTuners) {
      let dynamicOccupied: ReadonlySet<string> | readonly string[];
      try {
        dynamicOccupied = await this.getExternalOccupiedTuners();
      } catch (error) {
        this.reportError(error, { operation: "external_status" });
        return { ok: false, reason: "unavailable" };
      }
      for (const tunerId of dynamicOccupied) {
        if (!brokerLeased.has(tunerId)) {
          external.add(tunerId);
        }
      }
    }

    const used = new Set<string>(external);
    for (const tunerId of brokerLeased) {
      used.add(tunerId);
    }
    const free = this.tunerIds.find((tunerId) => !used.has(tunerId));
    if (free) {
      return { ok: true, tunerId: free };
    }

    // Reclaim an idle grace-period lease if one holds a configured, non-externally-occupied tuner
    const configured = new Set(this.tunerIds);
    let reclaimStopFailed = false;
    for (const lease of this.leases.values()) {
      if (
        !lease.stopPending &&
        lease.viewerIds.length === 0 &&
        configured.has(lease.tunerId) &&
        !external.has(lease.tunerId)
      ) {
        this.cancelGraceStop(lease);
        lease.stopPending = true;
        try {
          await this.driver.stop({
            leaseId: lease.leaseId,
            tunerId: lease.tunerId,
            generation: lease.generation,
          });
        } catch (error) {
          reclaimStopFailed = true;
          this.reportError(error, {
            operation: "stop",
            leaseId: lease.leaseId,
            tunerId: lease.tunerId,
          });
          if (this.leases.get(lease.leaseId) === lease && lease.viewerIds.length === 0) {
            this.scheduleStopRetry(lease);
          }
          continue;
        }
        this.leases.delete(lease.leaseId);
        return { ok: true, tunerId: lease.tunerId };
      }
    }

    return { ok: false, reason: reclaimStopFailed ? "stream_error" : "busy" };
  }

  private toViewerSession(
    lease: InternalLease,
    viewer: InternalViewer,
    role: ViewerRole,
  ): ViewerSession {
    return {
      leaseId: lease.leaseId,
      tunerId: lease.tunerId,
      channelId: lease.channelId,
      quality: lease.quality,
      generation: lease.generation,
      viewerId: viewer.viewerId,
      viewerToken: viewer.viewerToken,
      role,
    };
  }
}
