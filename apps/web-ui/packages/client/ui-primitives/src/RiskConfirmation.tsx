/**
 * Controlled risk acknowledgement dialog shared by product surfaces that
 * must gate a sensitive action behind an explicit checkbox.
 */
import { Button } from "./Button.tsx";
import { Checkbox } from "./Checkbox.tsx";
import { IconWarningOutlineRegular } from "./icons/index.tsx";
import { Modal } from "./Modal.tsx";
import { Tag } from "./Tag.tsx";
import css from "./RiskConfirmation.module.css";

export interface RiskConfirmationProps {
  open: boolean;
  title: string;
  description: string;
  acknowledgeLabel: string;
  cancelLabel: string;
  closeLabel: string;
  confirmLabel: string;
  acknowledged: boolean;
  disabled?: boolean;
  /** Confirm button tone; defaults to "danger" for risk-gated actions. */
  tone?: "danger" | "primary";
  /** Optional concise risk badge rendered as a state-colored Tag above the copy. */
  riskLabel?: string;
  onAcknowledgedChange: (acknowledged: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Render one in-page confirmation whose primary action is unavailable until
 * the caller-controlled acknowledgement is checked.
 */
export function RiskConfirmation({
  open,
  title,
  description,
  acknowledgeLabel,
  cancelLabel,
  closeLabel,
  confirmLabel,
  acknowledged,
  disabled = false,
  tone = "danger",
  riskLabel,
  onAcknowledgedChange,
  onCancel,
  onConfirm,
}: RiskConfirmationProps) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      closeLabel={closeLabel}
      className={css.confirmation ?? ""}
      contentClassName={css.confirmationContent ?? ""}
      footer={
        <>
          <Button variant="outline" className={css.modalAction} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            variant="primary"
            className={
              tone === "danger"
                ? `${css.confirmAction ?? ""} ${css.confirmDanger ?? ""}`.trim()
                : css.confirmAction
            }
            disabled={disabled || !acknowledged}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {riskLabel !== undefined && riskLabel !== "" && (
        <div className={css.riskTagRow}>
          <Tag tone={tone === "danger" ? "danger" : "warning"}>{riskLabel}</Tag>
        </div>
      )}
      <div className={css.warning}>
        <IconWarningOutlineRegular size={16} className={css.warningIcon} />
        <p>{description}</p>
      </div>
      <Checkbox
        checked={acknowledged}
        disabled={disabled}
        label={acknowledgeLabel}
        className={css.acknowledgement}
        inputProps={{ "data-modal-autofocus": true }}
        onChange={onAcknowledgedChange}
      />
    </Modal>
  );
}
