/**
 * Native declarative interactive card body (`kind: "spec"`).
 * Renders all 19 V1b spec node types using `ui-primitives`, evaluates safe AST
 * expressions locally on every interaction for instant reactivity, enforces
 * required validation on visible fields in `blocking` mode, and restores
 * read-only `submission.state` on review expand.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  evaluateSpecExpression,
  evaluateSpecVisibleWhen,
  interpolateSpecText,
  type UiCardSpecNode,
  type UiCardSpecPayload,
  type UiCardSpecPrimitive,
  type UiCardSpecSectionNode,
  type UiCardSpecState,
  type UiCardSpecStateValue,
  type UiCardSpecSubmission,
  type UiCardSpecTone,
  type UiCardStatus,
} from "@codexhost/shared-contracts";
import {
  Button,
  Checkbox,
  DateField,
  DisclosureRow,
  FormField,
  IconChevronRightOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  NumberInput,
  observeComposition,
  SegmentedControl,
  SelectField,
  ShortcutKeys,
  Slider,
  SlidingListHighlight,
  StateDot,
  Switch,
  Tag,
  Textarea,
  UiIcon,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildInitialSpecState,
  buildReadonlySpecState,
  buildSpecSubmissionSummary,
  cloneSpecState,
  collectSpecRequiredErrors,
} from "./spec-card-state.ts";
import { SpecDataTable, type SpecTableLabels } from "./SpecDataTable.tsx";
import { SpecMiniChart } from "./SpecMiniChart.tsx";
import css from "./SpecCardBody.module.css";

export interface SpecCardLabels {
  readonly submit: string;
  readonly submitting: string;
  readonly dismiss: string;
  readonly reset: string;
  readonly requiredField: string;
  readonly missingRequired: (count: number) => string;
  readonly selectPlaceholder: string;
  readonly datePlaceholder: string;
  readonly dateToday: string;
  readonly dateClear: string;
  readonly dateWeekdays: readonly string[];
  readonly chartFallbackLabel: string;
  readonly booleanTrue: string;
  readonly booleanFalse: string;
  readonly table: SpecTableLabels;
}

export interface SpecCardHeaderActionsProps {
  readonly canReset: boolean;
  readonly onReset: () => void;
  readonly labels: Pick<SpecCardLabels, "reset">;
}

export function SpecCardHeaderActions({
  canReset,
  onReset,
  labels,
}: SpecCardHeaderActionsProps): ReactNode {
  if (!canReset) return null;
  return (
    <div className={css.headerActionGroup}>
      <Button
        variant="ghost"
        size="sm"
        className={css.headerActionBtn}
        title={labels.reset}
        aria-label={labels.reset}
        onClick={onReset}
      >
        <UiIcon icon={RefreshIcon} size={14} />
      </Button>
    </div>
  );
}

export interface SpecCardBodyProps {
  readonly payload: UiCardSpecPayload;
  readonly status: UiCardStatus;
  readonly submission?: UiCardSpecSubmission | undefined;
  readonly submitting?: boolean | undefined;
  readonly resetKey: number;
  readonly draftState?: UiCardSpecState | undefined;
  readonly onDraftChange?: ((next: UiCardSpecState) => void) | undefined;
  readonly onSubmit: (submission: UiCardSpecSubmission) => void;
  readonly onDismiss: () => void;
  readonly labels: SpecCardLabels;
}

function mapToneToTagTone(tone: UiCardSpecTone | undefined): TagTone {
  switch (tone) {
    case "accent":
      return "info";
    case "success":
      return "success";
    case "warn":
      return "warning";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);
}

function isCompactDisplayOnly(nodes: readonly UiCardSpecNode[], state: UiCardSpecState): boolean {
  let visibleCount = 0;
  for (const child of nodes) {
    if (!evaluateSpecVisibleWhen(child.visibleWhen, state)) continue;
    visibleCount += 1;
    if (child.type !== "metric" && child.type !== "badge") {
      return false;
    }
  }
  return visibleCount > 0;
}

function SpecSectionBlock({
  node,
  state,
  children,
}: {
  readonly node: UiCardSpecSectionNode;
  readonly state: UiCardSpecState;
  readonly children: ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(node.defaultOpen ?? true);
  const title = interpolateSpecText(node.title, state);
  const description = node.description ? interpolateSpecText(node.description, state) : undefined;

  return (
    <div className={css.sectionBlock} data-open={open ? "true" : undefined}>
      <DisclosureRow
        icon={<IconChevronRightOutlineRegular size={14} />}
        title={title}
        open={open}
        expandable
        expandOnRowClick
        previewChevron
        keepContentWhenOpen={Boolean(description)}
        onToggle={() => setOpen((current) => !current)}
        className={css.disclosure}
        rowClassName={css.disclosureRow}
        titleClassName={css.disclosureTitle}
        contentClassName={css.disclosureContent}
        contentLayoutClassName={css.disclosureContentLayout}
        collapsedContent={
          description ? <span className={css.sectionDescription}>{description}</span> : undefined
        }
      >
        <div className={css.sectionBody}>{children}</div>
      </DisclosureRow>
    </div>
  );
}

export function SpecCardBody({
  payload,
  status,
  submission,
  submitting = false,
  resetKey,
  draftState: controlledDraftState,
  onDraftChange,
  onSubmit,
  onDismiss,
  labels,
}: SpecCardBodyProps): ReactNode {
  const baseId = useId();
  const isReadonly = status !== "pending";
  const isBlocking = payload.interactionMode === "blocking";

  const initialSpecState = useMemo(() => buildInitialSpecState(payload), [payload]);
  const [localDraftState, setLocalDraftState] = useState<UiCardSpecState>(() =>
    buildInitialSpecState(payload),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  const draftState =
    controlledDraftState ?? (onDraftChange !== undefined ? initialSpecState : localDraftState);
  const draftStateRef = useRef<UiCardSpecState>(draftState);
  draftStateRef.current = draftState;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const compositionGuardRef = useRef<{
    guards(event: KeyboardEvent): boolean;
    dispose(): void;
  } | null>(null);

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      setLocalDraftState(buildInitialSpecState(payload));
      setErrors({});
    }
  }, [payload, resetKey]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const guard = observeComposition(document);
    compositionGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionGuardRef.current === guard) compositionGuardRef.current = null;
    };
  }, []);

  const activeState = useMemo<UiCardSpecState>(() => {
    if (isReadonly) {
      return buildReadonlySpecState(payload, submission?.state);
    }
    return draftState;
  }, [draftState, isReadonly, payload, submission?.state]);

  const setFieldValue = useCallback(
    (stateKey: string, nextValue: UiCardSpecStateValue) => {
      if (isReadonly || submitting) return;
      const nextState: UiCardSpecState = {
        ...draftStateRef.current,
        [stateKey]: nextValue,
      };
      draftStateRef.current = nextState;
      if (onDraftChange !== undefined) {
        onDraftChange(nextState);
      } else {
        setLocalDraftState(nextState);
      }
      setErrors((current) => {
        if (!Object.prototype.hasOwnProperty.call(current, stateKey)) return current;
        const copy = { ...current };
        delete copy[stateKey];
        return copy;
      });
    },
    [isReadonly, onDraftChange, submitting],
  );

  const handleSelectTableRow = useCallback(
    (stateKey: string, value: UiCardSpecPrimitive) => {
      setFieldValue(stateKey, value);
    },
    [setFieldValue],
  );

  const handleCommit = useCallback((): void => {
    if (isReadonly || submitting || !isBlocking) return;
    const latestDraft = draftStateRef.current;
    const nextErrors = collectSpecRequiredErrors(payload.nodes, latestDraft, labels.requiredField);
    const errorKeys = Object.keys(nextErrors);
    if (errorKeys.length > 0) {
      setErrors(nextErrors);
      const firstKey = errorKeys[0]!;
      const target = rootRef.current?.querySelector<HTMLElement>(
        `[data-spec-field-key="${CSS.escape(firstKey)}"]`,
      );
      target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }

    const summary = buildSpecSubmissionSummary(payload, latestDraft, labels);
    onSubmit({
      kind: "spec",
      state: cloneSpecState(latestDraft),
      ...(summary !== undefined ? { summary } : {}),
    });
  }, [isBlocking, isReadonly, labels, onSubmit, payload, submitting]);

  const handleRootKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (isReadonly || submitting || !isBlocking) return;
      if (
        event.nativeEvent.isComposing ||
        compositionGuardRef.current?.guards(event.nativeEvent) === true
      ) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        handleCommit();
      }
    },
    [handleCommit, isBlocking, isReadonly, submitting],
  );

  const renderNode = (node: UiCardSpecNode, pathKey: string): ReactNode => {
    if (!evaluateSpecVisibleWhen(node.visibleWhen, activeState)) {
      return null;
    }

    const nodeKey = node.id ? `${pathKey}:${node.id}` : pathKey;

    switch (node.type) {
      case "stack": {
        const gap = node.gap ?? "md";
        const align = node.align ?? (node.direction === "horizontal" ? "center" : "stretch");
        const justify = node.justify ?? "start";
        return (
          <div
            key={nodeKey}
            className={css.stack}
            data-direction={node.direction}
            data-gap={gap}
            data-align={align}
            data-justify={justify}
          >
            {node.children.map((child, idx) => renderNode(child, `${nodeKey}.${idx}`))}
          </div>
        );
      }

      case "grid": {
        const gap = node.gap ?? "md";
        const compactTiles = isCompactDisplayOnly(node.children, activeState);
        return (
          <div
            key={nodeKey}
            className={css.grid}
            data-cols={String(node.cols)}
            data-gap={gap}
            data-compact-grid={compactTiles ? "true" : undefined}
          >
            {node.children.map((child, idx) => renderNode(child, `${nodeKey}.${idx}`))}
          </div>
        );
      }

      case "section": {
        return (
          <SpecSectionBlock key={nodeKey} node={node} state={activeState}>
            {node.children.map((child, idx) => renderNode(child, `${nodeKey}.${idx}`))}
          </SpecSectionBlock>
        );
      }

      case "text": {
        const variant = node.variant ?? "body";
        const text = interpolateSpecText(node.content, activeState);
        if (variant === "code") {
          return (
            <pre key={nodeKey} className={css.textCode}>
              <code>{text}</code>
            </pre>
          );
        }
        return (
          <p key={nodeKey} className={css.text} data-variant={variant}>
            {text}
          </p>
        );
      }

      case "metric": {
        const tone = node.tone ?? "neutral";
        const label = interpolateSpecText(node.label, activeState);
        const value = interpolateSpecText(node.value, activeState);
        const delta = node.delta ? interpolateSpecText(node.delta, activeState) : undefined;
        const caption = node.caption ? interpolateSpecText(node.caption, activeState) : undefined;
        return (
          <div key={nodeKey} className={css.metric} data-tone={tone}>
            <span className={css.metricLabel}>{label}</span>
            <div className={css.metricValueRow}>
              <span className={css.metricValue} data-tone={tone}>
                {value}
              </span>
              {delta && (
                <span className={css.metricDelta} data-tone={tone}>
                  {delta}
                </span>
              )}
            </div>
            {caption && <span className={css.metricCaption}>{caption}</span>}
          </div>
        );
      }

      case "callout": {
        const tone = node.tone ?? "info";
        const title = node.title ? interpolateSpecText(node.title, activeState) : undefined;
        const content = interpolateSpecText(node.content, activeState);
        const calloutIcon =
          tone === "success" ? (
            <UiIcon icon={CheckmarkCircle02Icon} size={15} />
          ) : tone === "warn" ? (
            <IconWarningOutlineRegular size={15} />
          ) : tone === "error" ? (
            <UiIcon icon={AlertCircleIcon} size={15} />
          ) : (
            <UiIcon icon={InformationCircleIcon} size={15} />
          );

        return (
          <div key={nodeKey} className={css.callout} data-tone={tone} role="note">
            <span className={css.calloutIcon} aria-hidden="true">
              {calloutIcon}
            </span>
            <div className={css.calloutBody}>
              {title && <div className={css.calloutTitle}>{title}</div>}
              <div className={css.calloutContent}>{content}</div>
            </div>
          </div>
        );
      }

      case "badge": {
        const label = interpolateSpecText(node.label, activeState);
        return (
          <span key={nodeKey} className={css.badgeWrap}>
            <Tag tone={mapToneToTagTone(node.tone)}>{label}</Tag>
          </span>
        );
      }

      case "divider": {
        const label = node.label ? interpolateSpecText(node.label, activeState).trim() : "";
        if (label.length === 0) {
          return <hr key={nodeKey} className={css.dividerLine} />;
        }
        return (
          <div key={nodeKey} className={css.dividerWithLabel} role="separator">
            <span className={css.dividerRule} aria-hidden="true" />
            <span className={css.dividerLabel}>{label}</span>
            <span className={css.dividerRule} aria-hidden="true" />
          </div>
        );
      }

      case "progress": {
        const max = node.max ?? 100;
        let rawVal = node.value ?? 0;
        let valid = typeof rawVal === "number" && Number.isFinite(rawVal);
        if (node.valueExpr !== undefined) {
          const evaluated = evaluateSpecExpression(node.valueExpr, activeState);
          if (
            evaluated.ok &&
            typeof evaluated.value === "number" &&
            Number.isFinite(evaluated.value)
          ) {
            rawVal = evaluated.value;
            valid = true;
          } else {
            rawVal = 0;
            valid = false;
          }
        }
        const ratio = valid && max > 0 ? Math.min(1, Math.max(0, rawVal / max)) : 0;
        const pct = Math.round(ratio * 100);
        const tone = node.tone ?? "accent";
        const label = node.label ? interpolateSpecText(node.label, activeState) : undefined;
        const caption = node.caption ? interpolateSpecText(node.caption, activeState) : undefined;
        const fillStyle = {
          "--spec-progress-pct": `${(ratio * 100).toFixed(2)}%`,
        } as CSSProperties;

        return (
          <div key={nodeKey} className={css.progress}>
            <div className={css.progressHead}>
              <span className={css.progressLabel}>{label ?? ""}</span>
              <span className={css.progressPct} data-tone={tone}>
                {valid ? `${pct}%` : "—"}
              </span>
            </div>
            <div
              className={css.progressTrack}
              role="progressbar"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={max}
              aria-valuenow={valid ? rawVal : undefined}
            >
              <div className={css.progressFill} data-tone={tone} style={fillStyle} />
            </div>
            {caption && <span className={css.progressCaption}>{caption}</span>}
          </div>
        );
      }

      case "input": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
        const disabled = node.disabled === true || submitting;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={disabled}
            >
              <Input
                id={controlId}
                value={value}
                placeholder={node.placeholder}
                maxLength={node.maxLength}
                readOnly={isReadonly}
                disabled={disabled}
                invalid={fieldError !== undefined}
                onChange={(event) => setFieldValue(node.stateKey, event.target.value)}
              />
            </FormField>
          </div>
        );
      }

      case "textarea": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
        const disabled = node.disabled === true || submitting;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={disabled}
            >
              <Textarea
                id={controlId}
                value={value}
                placeholder={node.placeholder}
                rows={node.rows ?? 3}
                maxLength={node.maxLength}
                readOnly={isReadonly}
                disabled={disabled}
                invalid={fieldError !== undefined}
                onChange={(event) => setFieldValue(node.stateKey, event.target.value)}
              />
            </FormField>
          </div>
        );
      }

      case "number": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        const disabled = node.disabled === true || submitting;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={disabled}
            >
              <NumberInput
                id={controlId}
                value={value}
                min={node.min}
                max={node.max}
                step={node.step}
                unit={node.unit}
                placeholder={node.placeholder}
                readOnly={isReadonly}
                disabled={disabled}
                aria-invalid={fieldError !== undefined || undefined}
                onValueChange={(next) => setFieldValue(node.stateKey, next)}
              />
            </FormField>
          </div>
        );
      }

      case "slider": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "number" && Number.isFinite(raw) ? raw : node.min;
        const disabled = node.disabled === true || submitting;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={disabled}
            >
              <Slider
                id={controlId}
                value={value}
                min={node.min}
                max={node.max}
                step={node.step}
                unit={node.unit}
                presets={node.presets}
                ariaLabel={node.label}
                readOnly={isReadonly}
                disabled={disabled}
                onChange={(next) => setFieldValue(node.stateKey, next)}
              />
            </FormField>
          </div>
        );
      }

      case "switch": {
        const raw = activeState[node.stateKey];
        const checked = raw === true;
        const disabled = node.disabled === true || submitting || isReadonly;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              disabled={node.disabled === true || submitting}
            >
              <div
                className={css.switchRow}
                data-interactive={!disabled ? "true" : undefined}
                onClick={(event) => {
                  if (disabled) return;
                  if (
                    event.target instanceof HTMLElement &&
                    event.target.closest('button[role="switch"]')
                  ) {
                    return;
                  }
                  setFieldValue(node.stateKey, !checked);
                }}
              >
                <span className={css.switchLabel}>{node.label}</span>
                <Switch
                  checked={checked}
                  label={node.label}
                  disabled={disabled}
                  onChange={(next) => setFieldValue(node.stateKey, next)}
                />
              </div>
            </FormField>
          </div>
        );
      }

      case "select": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "string" ? raw : "";
        const disabled = node.disabled === true || submitting || isReadonly;
        const fieldError = errors[node.stateKey];
        const useSegmented = node.display === "segmented" && node.options.length >= 2;
        const segmentedValue = node.options.some((opt) => opt.value === value)
          ? value
          : (node.options[0]?.value ?? "");

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={useSegmented ? undefined : controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={node.disabled === true || submitting}
            >
              {useSegmented ? (
                <div className={css.segmentedWrap}>
                  <SegmentedControl
                    id={controlId}
                    value={segmentedValue}
                    options={node.options.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                      ...(opt.description ? { title: opt.description } : {}),
                    }))}
                    label={node.label}
                    disabled={disabled}
                    className={css.segmentedControl}
                    onChange={(next) => setFieldValue(node.stateKey, next)}
                  />
                </div>
              ) : (
                <SelectField
                  id={controlId}
                  value={value}
                  options={node.options}
                  placeholder={node.placeholder ?? labels.selectPlaceholder}
                  ariaLabel={node.label}
                  invalid={fieldError !== undefined}
                  disabled={disabled}
                  onChange={(next) => setFieldValue(node.stateKey, next)}
                />
              )}
            </FormField>
          </div>
        );
      }

      case "choice": {
        const raw = activeState[node.stateKey];
        const isMultiple = node.multiple === true;
        const selectedArray = Array.isArray(raw) ? raw : [];
        const selectedSingle = typeof raw === "string" ? raw : "";
        const disabled = node.disabled === true || submitting || isReadonly;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={node.disabled === true || submitting}
            >
              <SlidingListHighlight
                className={css.choiceList}
                itemSelector="[data-slide-item]"
                disabled={disabled}
                role={isMultiple ? "group" : "radiogroup"}
                aria-label={node.label}
              >
                {node.options.map((option) => {
                  if (isMultiple) {
                    const checked = selectedArray.includes(option.value);
                    const toggleMulti = (nextChecked: boolean): void => {
                      if (disabled) return;
                      const nextList = nextChecked
                        ? selectedArray.includes(option.value)
                          ? selectedArray
                          : [...selectedArray, option.value]
                        : selectedArray.filter((item) => item !== option.value);
                      setFieldValue(node.stateKey, nextList);
                    };
                    return (
                      <div
                        key={option.value}
                        data-slide-item=""
                        data-selected={checked ? "true" : undefined}
                        className={clsx(
                          css.choiceMultiRow,
                          checked && css.choiceRowSelected,
                          disabled && css.choiceRowDisabled,
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={disabled}
                          className={css.choiceCheckbox}
                          onChange={toggleMulti}
                          label={
                            <span className={css.choiceText}>
                              <span className={css.choiceLabel}>{option.label}</span>
                              {option.description && (
                                <span className={css.choiceDescription}>{option.description}</span>
                              )}
                            </span>
                          }
                        />
                      </div>
                    );
                  }

                  const selected = selectedSingle === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={disabled}
                      data-slide-item=""
                      data-selected={selected ? "true" : undefined}
                      className={clsx(css.choiceRow, selected && css.choiceRowSelected)}
                      onClick={() => setFieldValue(node.stateKey, option.value)}
                    >
                      <span
                        className={css.choiceRadio}
                        data-selected={selected ? "true" : undefined}
                        aria-hidden="true"
                      >
                        {selected && <UiIcon icon={Tick02Icon} size={11} strokeWidth={2.2} />}
                      </span>
                      <span className={css.choiceText}>
                        <span className={css.choiceLabel}>{option.label}</span>
                        {option.description && (
                          <span className={css.choiceDescription}>{option.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </SlidingListHighlight>
            </FormField>
          </div>
        );
      }

      case "date": {
        const controlId = `${baseId}-${node.stateKey}`;
        const raw = activeState[node.stateKey];
        const value = typeof raw === "string" ? raw : "";
        const disabled = node.disabled === true || submitting;
        const fieldError = errors[node.stateKey];

        return (
          <div key={nodeKey} data-spec-field-key={node.stateKey} className={css.fieldWrap}>
            <FormField
              label={node.label}
              htmlFor={controlId}
              description={
                node.description ? interpolateSpecText(node.description, activeState) : undefined
              }
              error={fieldError}
              required={node.required}
              disabled={disabled}
            >
              <DateField
                id={controlId}
                value={value}
                min={node.min}
                max={node.max}
                placeholder={node.placeholder ?? labels.datePlaceholder}
                ariaLabel={node.label}
                todayLabel={labels.dateToday}
                clearLabel={labels.dateClear}
                weekdays={labels.dateWeekdays}
                readOnly={isReadonly}
                disabled={disabled}
                onChange={(next) => setFieldValue(node.stateKey, next)}
              />
            </FormField>
          </div>
        );
      }

      case "table":
        return (
          <SpecDataTable
            key={nodeKey}
            node={node}
            state={activeState}
            readOnly={isReadonly || submitting}
            onSelectRow={handleSelectTableRow}
            labels={labels.table}
          />
        );

      case "chart":
        return (
          <SpecMiniChart
            key={nodeKey}
            node={node}
            state={activeState}
            fallbackLabel={labels.chartFallbackLabel}
          />
        );

      default: {
        const _exhaustive: never = node;
        void _exhaustive;
        return null;
      }
    }
  };

  const errorCount = Object.keys(errors).length;
  const submitShortcutKeys = useMemo(() => (isMacPlatform() ? ["⌘", "↵"] : ["Ctrl", "↵"]), []);

  return (
    <div ref={rootRef} className={css.root} data-spec-card-body="" onKeyDown={handleRootKeyDown}>
      <div className={css.nodes}>
        {payload.nodes.map((node, index) => renderNode(node, `n${index}`))}
      </div>

      {isBlocking && !isReadonly && (
        <div className={css.footer}>
          <div className={css.footerMeta} aria-live="polite">
            {errorCount > 0 && (
              <span className={css.footerError} role="alert">
                <IconWarningOutlineRegular size={14} className={css.footerErrorIcon} />
                <span>{labels.missingRequired(errorCount)}</span>
              </span>
            )}
          </div>

          <div className={css.footerActions}>
            {payload.allowDismiss !== false && (
              <Button
                variant="ghost"
                size="sm"
                className={css.dismissButton}
                disabled={submitting}
                onClick={onDismiss}
              >
                {payload.dismissLabel || labels.dismiss}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              className={css.primaryButton}
              disabled={submitting}
              onClick={handleCommit}
            >
              {submitting && <StateDot state="ongoing" size={13} inheritColor />}
              <span className={css.primaryButtonLabel}>
                {submitting ? labels.submitting : payload.submitLabel || labels.submit}
              </span>
              {!submitting && (
                <ShortcutKeys keys={submitShortcutKeys} className={css.submitShortcut} />
              )}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
