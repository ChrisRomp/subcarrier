import type {
  StreamDriver,
  StreamGenerationInfo,
  StreamRetuneRequest,
  StreamStartRequest,
  StreamStopRequest,
} from "../sessions/types.js";
import type { FfmpegHlsManager } from "./ffmpeg-hls-manager.js";

export class FfmpegStreamDriver implements StreamDriver {
  private readonly manager: FfmpegHlsManager;

  constructor(manager: FfmpegHlsManager) {
    this.manager = manager;
  }

  async start(request: StreamStartRequest): Promise<StreamGenerationInfo> {
    const status = await this.manager.start({
      leaseId: request.leaseId,
      tunerId: request.tunerId,
      channel: request.channelId,
      ...(request.quality !== undefined ? { transcodeProfile: request.quality } : {}),
    });
    return { generation: status.generationId };
  }

  async retune(request: StreamRetuneRequest): Promise<StreamGenerationInfo> {
    const status = await this.manager.retune({
      leaseId: request.leaseId,
      tunerId: request.tunerId,
      channel: request.channelId,
      ...(request.quality !== undefined ? { transcodeProfile: request.quality } : {}),
      expectedGenerationId: request.previousGeneration,
    });
    return { generation: status.generationId };
  }

  async stop(request: StreamStopRequest): Promise<void> {
    await this.manager.stop(request.leaseId, request.generation);
  }
}

export function createFfmpegStreamDriver(manager: FfmpegHlsManager): FfmpegStreamDriver {
  return new FfmpegStreamDriver(manager);
}
