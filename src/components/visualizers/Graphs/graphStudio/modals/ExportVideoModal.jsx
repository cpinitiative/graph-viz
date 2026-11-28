import ModalFrame, {
  modalBodyTextClass,
  modalPrimaryButtonClass,
  modalSecondaryButtonClass,
} from './ModalFrame';

const ExportVideoModal = ({ open, onClose, onExport }) => {
  if (!open) return null;

  return (
    <ModalFrame
      open={open}
      titleId="export-video-title"
      title="Export MP4 Video"
      maxWidthClass="max-w-md"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className={modalSecondaryButtonClass}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className={modalPrimaryButtonClass}
            onClick={onExport}
          >
            Export
          </button>
        </>
      }
    >
      <p className={modalBodyTextClass}>
        Export the selected frames at 1280 × 720 and 30 fps. The video keeps
        your pan, zoom, captions, and legend. Extra space uses the canvas
        background color.
      </p>
    </ModalFrame>
  );
};

export default ExportVideoModal;
