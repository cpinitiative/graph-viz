import { normalizeFrameDuration } from './frameDuration.js';
import {
  CAPTURE_MODE,
  createCaptureCanvas,
  downloadBlob,
  EXPORT_CAPTURE_SVG_ELEMENT_ID,
  getGraphSvgElement,
  IMAGE_FRAMING,
  loadSvgImageFromElement,
} from './timelineFrameCapture.js';

const AVC_CODEC = 'avc1.42E01F';
const MISSING_AVC_CONFIG =
  'Video encoder did not provide AVC decoder configuration';
export const VIDEO_EXPORT_FPS = 30;
const KEYFRAME_INTERVAL = 3 * VIDEO_EXPORT_FPS;
const ENCODE_BATCH_SIZE = 8;

export const buildVideoFramePlan = ({
  steps,
  frameIndexes,
  fps = VIDEO_EXPORT_FPS,
}) => {
  const sourceSteps = Array.isArray(steps) ? steps : [];
  const selectedFrameIndexes = Array.isArray(frameIndexes)
    ? frameIndexes.filter(
        index =>
          Number.isInteger(index) && index >= 0 && index < sourceSteps.length
      )
    : sourceSteps.map((_, index) => index);

  let elapsedMs = 0;
  let outputFrameOffset = 0;
  return selectedFrameIndexes.map(frameIndex => {
    const durationMs = normalizeFrameDuration(
      sourceSteps[frameIndex]?.durationMs
    );
    elapsedMs += durationMs;
    const endFrame = Math.round((elapsedMs * fps) / 1000);
    const outputFrameCount = Math.max(1, endFrame - outputFrameOffset);
    const descriptor = {
      frameIndex,
      durationMs,
      outputFrameCount,
      outputFrameOffset,
    };
    outputFrameOffset += outputFrameCount;
    return descriptor;
  });
};

const normalizeAvcMetadata = meta => {
  if (!meta?.decoderConfig) return meta;
  const { description } = meta.decoderConfig;
  if (!description?.byteLength) {
    throw new Error(MISSING_AVC_CONFIG);
  }
  return {
    ...meta,
    decoderConfig: {
      ...meta.decoderConfig,
      description: ArrayBuffer.isView(description)
        ? new Uint8Array(
            description.buffer,
            description.byteOffset,
            description.byteLength
          )
        : description,
    },
  };
};

/**
 * Renders timeline steps to an MP4 download.
 * Captures an explicit resolved-frame surface without navigating the editor.
 */
export async function exportTimelineVideo({
  steps,
  frameIndexes,
  renderFrame,
  signal,
  onProgress,
  svgElementId = EXPORT_CAPTURE_SVG_ELEMENT_ID,
}) {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('VideoEncoder API is not supported in this browser.');
  }
  if (!steps?.length) {
    throw new Error('No timeline frames to export');
  }
  const framePlan = buildVideoFramePlan({ steps, frameIndexes });
  if (!framePlan.length) {
    throw new Error('No timeline frames selected for export');
  }
  if (typeof renderFrame !== 'function') {
    throw new Error('Video export renderer is unavailable');
  }

  const outputFrames = framePlan.reduce(
    (sum, frame) => sum + frame.outputFrameCount,
    0
  );
  if (outputFrames > VIDEO_EXPORT_FPS * 600)
    throw new Error(
      'Video exports are limited to 10 minutes. Select a shorter frame range.'
    );
  signal?.throwIfAborted();
  const Mp4Muxer = await import('mp4-muxer');
  const firstSvg =
    (await renderFrame(framePlan[0].frameIndex)) ??
    getGraphSvgElement(svgElementId);
  const { canvas, ctx, viewport } = createCaptureCanvas(firstSvg, {
    framingMode: IMAGE_FRAMING.presentation,
    captureMode: CAPTURE_MODE.video,
  });

  const muxer = new Mp4Muxer.Muxer({
    target: new Mp4Muxer.ArrayBufferTarget(),
    video: { codec: 'avc', width: canvas.width, height: canvas.height },
    fastStart: 'in-memory',
  });
  const fps = VIDEO_EXPORT_FPS;
  const timestampForFrame = index => Math.round((index * 1_000_000) / fps);
  let receivedDecoderConfig = false;
  let encoderError = null;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (encoderError) return;
      try {
        const normalizedMeta = normalizeAvcMetadata(meta);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        // WebCodecs permits chunks without a duration. The muxer requires one.
        muxer.addVideoChunkRaw(
          data,
          chunk.type,
          chunk.timestamp,
          chunk.duration || timestampForFrame(1),
          normalizedMeta
        );
        if (normalizedMeta?.decoderConfig) receivedDecoderConfig = true;
      } catch (error) {
        // Exceptions escaping this callback do not reject the encoder's flush.
        encoderError = error;
      }
    },
    error: error => {
      encoderError ??= error;
    },
  });
  let frameIndex = 0;

  try {
    videoEncoder.configure({
      codec: AVC_CODEC,
      width: canvas.width,
      height: canvas.height,
      avc: { format: 'avc' },
      bitrate: 5_000_000,
      framerate: fps,
    });
    for (const descriptor of framePlan) {
      const svgEl =
        descriptor.frameIndex === framePlan[0].frameIndex
          ? firstSvg
          : ((await renderFrame(descriptor.frameIndex)) ??
            getGraphSvgElement(svgElementId));

      const img = await loadSvgImageFromElement({
        svgEl,
        width: canvas.width,
        height: canvas.height,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        framingMode: IMAGE_FRAMING.presentation,
      });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      for (let f = 0; f < descriptor.outputFrameCount; f += 1) {
        signal?.throwIfAborted();
        if (encoderError) throw encoderError;
        const timestamp = timestampForFrame(frameIndex);
        const frame = new VideoFrame(canvas, {
          timestamp,
          duration: timestampForFrame(frameIndex + 1) - timestamp,
        });
        try {
          videoEncoder.encode(frame, {
            keyFrame: frameIndex % KEYFRAME_INTERVAL === 0,
          });
        } finally {
          frame.close();
        }
        frameIndex += 1;
        if (
          videoEncoder.encodeQueueSize >= ENCODE_BATCH_SIZE ||
          frameIndex % ENCODE_BATCH_SIZE === 0
        ) {
          await videoEncoder.flush();
          if (encoderError) throw encoderError;
          onProgress?.(frameIndex / outputFrames);
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }
    }

    await videoEncoder.flush();
    if (encoderError) throw encoderError;
    if (!receivedDecoderConfig) {
      throw new Error(MISSING_AVC_CONFIG);
    }
    signal?.throwIfAborted();
    muxer.finalize();
    downloadBlob({
      blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }),
      filename: 'graph-export.mp4',
    });
  } catch (error) {
    throw encoderError ?? error;
  } finally {
    if (videoEncoder.state !== 'closed') videoEncoder.close();
  }
}
