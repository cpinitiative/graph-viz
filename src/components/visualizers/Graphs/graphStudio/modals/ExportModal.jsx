import { useEffect, useMemo, useRef, useState } from 'react';
import {
  clampExportFrameRange,
  resolveExportFrameIndexes,
} from '../lib/exportFrameRange';
import { isEditableKeyboardTarget } from '../lib/keyboardTargets';
import {
  EXPORT_CAPTURE_SVG_ELEMENT_ID,
  IMAGE_FRAMING,
  serializeCurrentFrameSvg,
  waitForExportReady,
} from '../lib/timelineFrameCapture';
import NativeSelect from '../NativeSelect';
import ModalFrame from './ModalFrame';

const PREVIEW_UPDATE_DELAY_MS = 400;
const IMAGE_FRAMING_LABELS = {
  [IMAGE_FRAMING.viewport]: 'Editor view',
  [IMAGE_FRAMING.presentation]: 'Editor view · 16:9',
  [IMAGE_FRAMING.fit]: 'Fit graph',
  [IMAGE_FRAMING.slide]: 'Slide 16:9',
};

const sectionClass =
  'space-y-4 border-b border-[#D7DEE8] bg-[#FFFFFF] p-5 last:border-b-0 dark:border-[#334155] dark:bg-[#111827]';
const actionClass =
  'min-h-[42px] border border-[#CBD5E1] bg-[#F8F9FA] px-3 py-2.5 text-sm font-semibold text-[#1E293B] transition-colors hover:bg-[#EEF2F6] disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#475569] dark:bg-[#1E293B] dark:text-[#F8FAFC] dark:hover:bg-[#334155]';
const primaryActionClass =
  'min-h-[42px] border border-[#0F2747] bg-[#0F2747] px-3 py-2.5 text-sm font-semibold text-[#FFFFFF] transition-colors hover:bg-[#173A68] disabled:cursor-not-allowed disabled:opacity-50';
const numberInputClass =
  'h-10 w-full border border-[#CBD5E1] bg-[#FFFFFF] px-3 py-2 text-sm font-medium text-[#1E293B] focus:border-[#0F2747] focus:outline-none focus:ring-1 focus:ring-[#0F2747] disabled:cursor-not-allowed disabled:bg-[#F1F5F9] disabled:text-[#94A3B8] dark:border-[#475569] dark:bg-[#1E293B] dark:text-[#F8FAFC] dark:disabled:bg-[#0F172A]';

const ExportModal = ({
  open,
  onClose,
  onExportText,
  onExportProject,
  onExportSvg,
  onExportPng,
  pngScale = 2,
  onPngScaleChange,
  imageFraming = IMAGE_FRAMING.viewport,
  onImageFramingChange,
  onExportVideo,
  onExportSlideshow,
  exportFrameRange,
  onExportFrameRangeChange,
  totalFrames,
  currentFrame = 0,
  previewFrameIndex = currentFrame,
  onPreviewFrameChange,
  previewCaptureToken,
  isExporting = false,
  onCancelExport,
  exportProgress = 0,
  steps = [],
}) => {
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewIdentity, setPreviewIdentity] = useState('');
  const [previewStatus, setPreviewStatus] = useState('idle');
  const [showDelayedPreviewStatus, setShowDelayedPreviewStatus] =
    useState(false);
  const [rangeDraft, setRangeDraft] = useState({
    startFrame: String(exportFrameRange?.startFrame ?? 1),
    endFrame: String(exportFrameRange?.endFrame ?? Math.max(1, totalFrames)),
  });
  const wasOpenRef = useRef(false);
  const activeRangeFieldRef = useRef(null);

  const maxFrame = Math.max(1, totalFrames);
  const frameRange = useMemo(
    () => ({
      mode: exportFrameRange?.mode ?? 'all',
      startFrame: exportFrameRange?.startFrame ?? 1,
      endFrame: exportFrameRange?.endFrame ?? maxFrame,
    }),
    [
      exportFrameRange?.endFrame,
      exportFrameRange?.mode,
      exportFrameRange?.startFrame,
      maxFrame,
    ]
  );
  const includedFrameIndexes = useMemo(
    () =>
      resolveExportFrameIndexes({
        frameCount: totalFrames,
        currentFrame,
        range: frameRange,
      }),
    [currentFrame, frameRange, totalFrames]
  );
  const selectedStep = steps[previewFrameIndex];
  const isCustomFrameRange = frameRange.mode === 'range';
  const requestedPreviewIdentity = useMemo(
    () =>
      JSON.stringify({
        frameIndex: previewFrameIndex,
        captureToken: previewCaptureToken,
        framing: imageFraming,
      }),
    [imageFraming, previewCaptureToken, previewFrameIndex]
  );
  const previewMatchesSelection =
    previewStatus === 'ready' &&
    previewIdentity === requestedPreviewIdentity &&
    Boolean(previewUrl);
  const imageExportReady = previewMatchesSelection && !isExporting;

  useEffect(() => {
    setRangeDraft(previousDraft => ({
      startFrame:
        activeRangeFieldRef.current === 'startFrame'
          ? previousDraft.startFrame
          : String(frameRange.startFrame),
      endFrame:
        activeRangeFieldRef.current === 'endFrame'
          ? previousDraft.endFrame
          : String(frameRange.endFrame),
    }));
  }, [frameRange.endFrame, frameRange.startFrame]);

  const updateRangeDraft = (field, value) => {
    if (!/^\d*$/.test(value)) return;
    setRangeDraft(previousDraft => ({ ...previousDraft, [field]: value }));
    // An unfinished endpoint can temporarily cross the other endpoint.
    const ordered =
      field === 'startFrame'
        ? Number(value) <= frameRange.endFrame
        : Number(value) >= frameRange.startFrame;
    if (value !== '' && ordered) {
      onExportFrameRangeChange?.({ [field]: value });
    }
  };

  const normalizeRangeDraft = () => {
    const field = activeRangeFieldRef.current;
    activeRangeFieldRef.current = null;
    const startFrame = Number(rangeDraft.startFrame || frameRange.startFrame);
    const endFrame = Number(rangeDraft.endFrame || frameRange.endFrame);
    const normalizedRange = clampExportFrameRange(
      {
        ...frameRange,
        startFrame:
          field === 'endFrame' ? Math.min(startFrame, endFrame) : startFrame,
        endFrame:
          field === 'startFrame' ? Math.max(startFrame, endFrame) : endFrame,
      },
      totalFrames
    );
    setRangeDraft({
      startFrame: String(normalizedRange.startFrame),
      endFrame: String(normalizedRange.endFrame),
    });
    onExportFrameRangeChange?.({
      startFrame: normalizedRange.startFrame,
      endFrame: normalizedRange.endFrame,
    });
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }

    const fallbackFrame =
      includedFrameIndexes.includes(currentFrame) &&
      Number.isInteger(currentFrame)
        ? currentFrame
        : (includedFrameIndexes[0] ?? 0);

    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      onPreviewFrameChange?.(fallbackFrame);
      return;
    }

    if (!includedFrameIndexes.includes(previewFrameIndex)) {
      onPreviewFrameChange?.(fallbackFrame);
    }
  }, [
    currentFrame,
    includedFrameIndexes,
    onPreviewFrameChange,
    open,
    previewFrameIndex,
  ]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = event => {
      if (event.key === 'Escape' && !isEditableKeyboardTarget(event.target)) {
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open]);

  useEffect(() => {
    if (!open || isExporting) return undefined;

    let active = true;
    let delayedStatusTimer = null;

    const updatePreview = async () => {
      try {
        setPreviewStatus('updating');
        setShowDelayedPreviewStatus(false);
        delayedStatusTimer = window.setTimeout(() => {
          if (active) setShowDelayedPreviewStatus(true);
        }, PREVIEW_UPDATE_DELAY_MS);
        await waitForExportReady({
          svgElementId: EXPORT_CAPTURE_SVG_ELEMENT_ID,
          frameIndex: previewFrameIndex,
          captureToken: previewCaptureToken,
        });
        const svgData = serializeCurrentFrameSvg({
          svgElementId: EXPORT_CAPTURE_SVG_ELEMENT_ID,
          framingMode: imageFraming,
        });
        if (!active) return;
        setPreviewUrl(
          `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgData)}`
        );
        setPreviewIdentity(requestedPreviewIdentity);
        if (delayedStatusTimer !== null) {
          window.clearTimeout(delayedStatusTimer);
          delayedStatusTimer = null;
        }
        setPreviewStatus('ready');
        setShowDelayedPreviewStatus(false);
      } catch {
        if (!active) return;
        if (delayedStatusTimer !== null) {
          window.clearTimeout(delayedStatusTimer);
          delayedStatusTimer = null;
        }
        setPreviewIdentity('');
        setPreviewStatus('error');
        setShowDelayedPreviewStatus(false);
      }
    };

    updatePreview();
    return () => {
      active = false;
      if (delayedStatusTimer !== null) {
        window.clearTimeout(delayedStatusTimer);
      }
    };
  }, [
    imageFraming,
    isExporting,
    open,
    previewCaptureToken,
    previewFrameIndex,
    requestedPreviewIdentity,
  ]);

  if (!open) return null;

  return (
    <ModalFrame
      open={open}
      testId="export-menu-modal"
      titleId="export-menu-title"
      title="Export"
      maxWidthClass="max-w-[1400px]"
      maxHeightClass="max-h-[96vh]"
      overlayClassName="p-2 sm:p-4"
      bodyClassName="grid min-h-0 flex-1 overflow-y-auto lg:grid-cols-[minmax(0,1fr)_390px] lg:overflow-hidden"
      bodyPadding={false}
      onClose={onClose}
      closeOnBackdrop
    >
      {isExporting && (
        <div
          role="status"
          className="flex items-center justify-between border-b border-slate-400 p-3 text-sm lg:col-span-2"
        >
          <span>Exporting… {Math.round(exportProgress * 100)}%</span>
          <button
            type="button"
            className={actionClass}
            onClick={onCancelExport}
          >
            Cancel export
          </button>
        </div>
      )}
      <section
        className="flex min-h-[440px] min-w-0 flex-col border-b border-[#CBD5E1] bg-[#E9EDF2] p-4 dark:border-[#334155] dark:bg-[#0B1220] sm:p-6 lg:min-h-0 lg:border-b-0 lg:border-r"
        data-testid="export-preview-section"
      >
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-semibold uppercase tracking-[0.16em] text-[#475569] dark:text-[#94A3B8]">
              Preview
            </div>
            <h3 className="mt-1 truncate text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              Frame {previewFrameIndex + 1}
              {selectedStep?.description
                ? ` — ${selectedStep.description}`
                : ''}
            </h3>
          </div>
          <div className="border border-[#CBD5E1] bg-[#FFFFFF] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[#475569] dark:border-[#475569] dark:bg-[#111827] dark:text-[#CBD5E1]">
            {IMAGE_FRAMING_LABELS[imageFraming] ??
              IMAGE_FRAMING_LABELS[IMAGE_FRAMING.viewport]}
          </div>
        </div>

        <div
          className="flex min-h-[300px] flex-1 items-center justify-center overflow-hidden border border-[#CBD5E1] bg-[#FFFFFF] p-4 shadow-[0_4px_16px_rgba(15,23,42,0.08)] dark:border-[#253449] dark:shadow-[0_0_0_1px_#FFFFFF0A] sm:p-6"
          data-preview-framing={imageFraming}
          data-preview-frame-index={previewFrameIndex}
          data-testid="export-preview-panel"
          data-preview-chrome="true"
        >
          {previewMatchesSelection ? (
            <div
              className="relative flex h-full w-full items-center justify-center"
              data-testid="export-preview-current-frame"
            >
              <img
                src={previewUrl}
                alt={`Export preview for frame ${previewFrameIndex + 1}`}
                className="block max-h-full max-w-full object-contain"
                data-testid="export-preview-image"
              />
              {previewStatus === 'updating' && showDelayedPreviewStatus && (
                <div
                  className="absolute bottom-2 right-2 border border-[#CBD5E1] bg-[#FFFFFF] px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#64748B] shadow-sm"
                  data-testid="export-preview-status"
                >
                  Updating preview…
                </div>
              )}
            </div>
          ) : (
            <div
              className="max-w-sm text-center text-sm text-[#64748B]"
              data-testid="export-preview-status"
            >
              {previewStatus === 'error'
                ? 'Preview unavailable. Select another frame or reopen export.'
                : isExporting
                  ? 'Exporting selected frames...'
                  : 'Preparing preview...'}
            </div>
          )}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
          PNG/SVG match this preview. Video and slides preserve the editor view
          inside a 16:9 frame; graph, text, and overlays scale together.
        </p>

        <div className="mt-4 flex-none border-t border-[#CBD5E1] pt-4 dark:border-[#334155]">
          <div className="mb-2 flex items-center justify-between gap-4">
            <h4 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#334155] dark:text-[#E2E8F0]">
              Frame Review
            </h4>
            <span className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
              {includedFrameIndexes.length}{' '}
              {includedFrameIndexes.length === 1 ? 'frame' : 'frames'}
            </span>
          </div>
          <div
            className="flex gap-2 overflow-x-auto pb-1"
            data-testid="export-preview-frame-list"
          >
            {includedFrameIndexes.map(frameIndex => {
              const step = steps[frameIndex];
              const isSelected = frameIndex === previewFrameIndex;
              return (
                <button
                  key={step?.id ?? frameIndex}
                  type="button"
                  aria-current={isSelected ? 'true' : undefined}
                  className={`min-h-[74px] w-[170px] flex-none border px-3 py-2.5 text-left transition-colors sm:w-[190px] ${
                    isSelected
                      ? 'border-[#B56A2D] bg-[#FFF7ED] text-[#7C2D12] dark:border-[#60A5FA] dark:bg-[#172554] dark:text-[#DBEAFE]'
                      : 'border-[#CBD5E1] bg-[#FFFFFF] text-[#334155] hover:border-[#94A3B8] hover:bg-[#F8FAFC] dark:border-[#475569] dark:bg-[#111827] dark:text-[#E2E8F0] dark:hover:border-[#64748B]'
                  }`}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-testid={`export-preview-frame-item-${frameIndex}`}
                  disabled={isExporting}
                  onClick={() => onPreviewFrameChange?.(frameIndex)}
                >
                  <span className="flex items-center justify-between gap-3">
                    <span className="text-xs font-semibold">
                      Frame {frameIndex + 1}
                    </span>
                    {Number.isFinite(Number(step?.durationMs)) && (
                      <span className="text-[10px] opacity-70">
                        {Number(step.durationMs)} ms
                      </span>
                    )}
                  </span>
                  <span className="mt-1 line-clamp-2 block text-[11px] leading-relaxed opacity-80">
                    {step?.description || `Timeline frame ${frameIndex + 1}`}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <aside className="min-h-0 overflow-y-visible border-[#CBD5E1] dark:border-[#334155] lg:overflow-y-auto">
        <section className={sectionClass}>
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#0F172A] dark:text-[#F8FAFC]">
            Timeline
          </h3>
          <div className="space-y-3" data-testid="export-frame-range-controls">
            <div className="text-xs font-semibold text-[#334155] dark:text-[#E2E8F0]">
              Export Frames
            </div>
            <div className="grid grid-cols-3 border border-[#CBD5E1] dark:border-[#475569]">
              {[
                ['all', 'All'],
                ['current', 'Selected'],
                ['range', 'Range'],
              ].map(([value, label]) => (
                <label
                  key={value}
                  className={`relative flex min-h-[38px] cursor-pointer items-center justify-center border-r border-[#CBD5E1] px-2 py-2 text-center text-[11px] font-semibold last:border-r-0 dark:border-[#475569] ${
                    frameRange.mode === value
                      ? 'bg-[#0F2747] text-[#FFFFFF]'
                      : 'bg-[#FFFFFF] text-[#475569] hover:bg-[#F1F5F9] dark:bg-[#111827] dark:text-[#CBD5E1] dark:hover:bg-[#1E293B]'
                  }`}
                >
                  <input
                    type="radio"
                    name="export-frame-range-mode"
                    value={value}
                    checked={frameRange.mode === value}
                    disabled={isExporting}
                    onChange={() => onExportFrameRangeChange?.({ mode: value })}
                    className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {isCustomFrameRange && (
              <div className="grid grid-cols-2 gap-3">
                <label
                  className="space-y-1.5"
                  htmlFor="export-frame-range-start"
                >
                  <span className="block text-xs font-semibold text-[#334155] dark:text-[#E2E8F0]">
                    Start Frame
                  </span>
                  <input
                    id="export-frame-range-start"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={rangeDraft.startFrame}
                    disabled={isExporting}
                    aria-label="Export start frame"
                    data-testid="export-frame-start-input"
                    onFocus={() => {
                      activeRangeFieldRef.current = 'startFrame';
                    }}
                    onChange={event =>
                      updateRangeDraft('startFrame', event.target.value)
                    }
                    onBlur={normalizeRangeDraft}
                    className={numberInputClass}
                  />
                </label>
                <label className="space-y-1.5" htmlFor="export-frame-range-end">
                  <span className="block text-xs font-semibold text-[#334155] dark:text-[#E2E8F0]">
                    End Frame
                  </span>
                  <input
                    id="export-frame-range-end"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={rangeDraft.endFrame}
                    disabled={isExporting}
                    aria-label="Export end frame"
                    data-testid="export-frame-end-input"
                    onFocus={() => {
                      activeRangeFieldRef.current = 'endFrame';
                    }}
                    onChange={event =>
                      updateRangeDraft('endFrame', event.target.value)
                    }
                    onBlur={normalizeRangeDraft}
                    className={numberInputClass}
                  />
                </label>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`${actionClass} w-full`}
            disabled={isExporting}
            onClick={() => onImageFramingChange?.(IMAGE_FRAMING.presentation)}
          >
            Preview video / slides · 16:9
          </button>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              className={primaryActionClass}
              data-testid="slideshow-export-button"
              disabled={!totalFrames || isExporting}
              onClick={onExportSlideshow}
            >
              Export Slideshow
            </button>
            <button
              type="button"
              className={actionClass}
              disabled={isExporting}
              onClick={() => {
                onClose?.();
                onExportVideo?.();
              }}
            >
              Export MP4
            </button>
          </div>
        </section>

        <section className={sectionClass}>
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#0F172A] dark:text-[#F8FAFC]">
            Selected Frame Image
          </h3>
          <div
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1"
            data-testid="image-export-controls"
          >
            <label className="space-y-1.5" htmlFor="png-scale-select">
              <span className="block text-xs font-semibold text-[#334155] dark:text-[#E2E8F0]">
                PNG Scale
              </span>
              <NativeSelect
                id="png-scale-select"
                value={pngScale}
                aria-label="PNG Scale"
                data-testid="png-scale-select"
                disabled={isExporting}
                onChange={event =>
                  onPngScaleChange?.(Number(event.target.value))
                }
                size="regular"
              >
                <option value={1}>1x</option>
                <option value={2}>2x (recommended)</option>
                <option value={3}>3x (high quality)</option>
              </NativeSelect>
            </label>
            <label className="space-y-1.5" htmlFor="image-framing-select">
              <span className="block text-xs font-semibold text-[#334155] dark:text-[#E2E8F0]">
                Image Framing
              </span>
              <NativeSelect
                id="image-framing-select"
                value={imageFraming}
                aria-label="Image Framing"
                data-testid="image-framing-select"
                disabled={isExporting}
                onChange={event => onImageFramingChange?.(event.target.value)}
                size="regular"
              >
                <option value={IMAGE_FRAMING.fit}>Fit graph</option>
                <option value={IMAGE_FRAMING.viewport}>
                  Editor view (default)
                </option>
                <option value={IMAGE_FRAMING.presentation}>
                  Editor view · 16:9
                </option>
                <option value={IMAGE_FRAMING.slide}>Slide 16:9</option>
              </NativeSelect>
              <span className="block text-[11px] leading-relaxed text-[#64748B] dark:text-[#94A3B8]">
                Editor view preserves your composition, including text and
                overlays. Fit graph deliberately resizes the graph. PNG scale
                changes resolution only.
              </span>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              className={primaryActionClass}
              data-testid="png-export-button"
              disabled={!imageExportReady}
              onClick={() => {
                if (imageExportReady) {
                  onExportPng?.({
                    frameIndex: previewFrameIndex,
                    captureToken: previewCaptureToken,
                    framingMode: imageFraming,
                  });
                }
              }}
            >
              Export PNG
            </button>
            <button
              type="button"
              className={actionClass}
              data-testid="svg-export-button"
              disabled={!imageExportReady}
              onClick={() => {
                if (imageExportReady) {
                  onExportSvg?.({
                    frameIndex: previewFrameIndex,
                    captureToken: previewCaptureToken,
                    framingMode: imageFraming,
                  });
                }
              }}
            >
              Export SVG
            </button>
          </div>
        </section>

        <section className={sectionClass}>
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#0F172A] dark:text-[#F8FAFC]">
            Project Data
          </h3>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              className={actionClass}
              data-testid="project-export-button"
              onClick={onExportProject}
            >
              Export Project
            </button>
            <button
              type="button"
              className={actionClass}
              onClick={onExportText}
            >
              Export Edge List
            </button>
          </div>
        </section>
      </aside>
    </ModalFrame>
  );
};

export default ExportModal;
