import { z } from "zod";
import {
  UI_CARD_SPEC_MAX_EXPR_CHARS,
  isForbiddenSpecKey,
  validateSpecExpressionSyntax,
  type UiCardSpecPrimitive,
  type UiCardSpecState,
  type UiCardSpecVisibleWhen,
  type UiCardSpecVisibleWhenCondition,
} from "./ui-card-spec-expr.js";

import { UI_CARD_SPEC_LIMITS } from "./ui-card-spec-limits.js";

export { UI_CARD_SPEC_LIMITS, UI_CARD_SPEC_MAX_EXPR_CHARS };
export const UI_CARD_MAX_SPEC_BYTES = UI_CARD_SPEC_LIMITS.maxPayloadBytes;
export const UI_CARD_SPEC_MAX_NODES = UI_CARD_SPEC_LIMITS.maxNodes;
export const UI_CARD_SPEC_MAX_DEPTH = UI_CARD_SPEC_LIMITS.maxNestingDepth;
export const UI_CARD_SPEC_MAX_STATE_KEYS = UI_CARD_SPEC_LIMITS.maxStateKeys;
export const UI_CARD_SPEC_MAX_OPTIONS = UI_CARD_SPEC_LIMITS.maxOptions;
export const UI_CARD_SPEC_MAX_TABLE_COLUMNS = UI_CARD_SPEC_LIMITS.maxTableColumns;
export const UI_CARD_SPEC_MAX_TABLE_ROWS = UI_CARD_SPEC_LIMITS.maxTableRows;
export const UI_CARD_SPEC_MAX_CHART_POINTS = UI_CARD_SPEC_LIMITS.maxChartPoints;

const UI_CARD_SPEC_MAX_SUMMARY_LENGTH = 4_000;

const nonblankString = z.string().refine((value) => value.trim().length > 0, {
  message: "String must not be empty or whitespace",
});

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export const uiCardSpecStateKeySchema = nonblankString
  .max(128)
  .refine((value) => !isForbiddenSpecKey(value), {
    message: "State key must not use a forbidden prototype property name",
  });

export const uiCardSpecExprSchema = nonblankString
  .max(UI_CARD_SPEC_MAX_EXPR_CHARS)
  .superRefine((expr, ctx) => {
    const check = validateSpecExpressionSyntax(expr);
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid spec expression: ${check.error}`,
      });
    }
  });

export const uiCardSpecPrimitiveSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const uiCardSpecStateValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.string()),
]);

function rejectForbiddenRawKeys(raw: unknown, ctx: z.RefinementCtx, label: string): void {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      if (isForbiddenSpecKey(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${label} key "${key}" is forbidden`,
        });
      }
    }
  }
}

export const uiCardSpecStateSchema: z.ZodType<UiCardSpecState, UiCardSpecState> = z
  .custom<UiCardSpecState>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
    { message: "Expected a spec state object" },
  )
  .superRefine((raw, ctx) => {
    rejectForbiddenRawKeys(raw, ctx, "Spec state");
  })
  .pipe(
    z.record(uiCardSpecStateKeySchema, uiCardSpecStateValueSchema).superRefine((state, ctx) => {
      const keys = Object.keys(state);
      if (keys.length > UI_CARD_SPEC_MAX_STATE_KEYS) {
        ctx.addIssue({
          code: "custom",
          message: `Spec state exceeds maximum of ${UI_CARD_SPEC_MAX_STATE_KEYS} keys`,
        });
      }
    }),
  );

export const uiCardSpecVisibleWhenConditionSchema: z.ZodType<UiCardSpecVisibleWhenCondition> =
  z.object({
    key: uiCardSpecStateKeySchema,
    eq: uiCardSpecPrimitiveSchema.optional(),
    neq: uiCardSpecPrimitiveSchema.optional(),
    truthy: z.boolean().optional(),
    in: z.array(uiCardSpecPrimitiveSchema).max(UI_CARD_SPEC_MAX_OPTIONS).optional(),
  });

export const uiCardSpecVisibleWhenSchema: z.ZodType<UiCardSpecVisibleWhen> = z.union([
  uiCardSpecExprSchema,
  uiCardSpecVisibleWhenConditionSchema,
]);

export const uiCardSpecGapSchema = z.enum(["sm", "md", "lg"]);
export type UiCardSpecGap = z.infer<typeof uiCardSpecGapSchema>;

export const uiCardSpecToneSchema = z.enum(["neutral", "accent", "success", "warn", "error"]);
export type UiCardSpecTone = z.infer<typeof uiCardSpecToneSchema>;

export const uiCardSpecCalloutToneSchema = z.enum(["info", "success", "warn", "error"]);
export type UiCardSpecCalloutTone = z.infer<typeof uiCardSpecCalloutToneSchema>;

export const uiCardSpecOptionSchema = z.object({
  value: z.string().min(1).max(128),
  label: nonblankString.max(256),
  description: z.string().max(512).optional(),
});
export type UiCardSpecOption = z.infer<typeof uiCardSpecOptionSchema>;

export const uiCardSpecSliderPresetSchema = z.object({
  label: nonblankString.max(64),
  value: z.number().finite(),
});
export type UiCardSpecSliderPreset = z.infer<typeof uiCardSpecSliderPresetSchema>;

export const uiCardSpecTableColumnSchema = z.object({
  key: uiCardSpecStateKeySchema,
  label: nonblankString.max(256),
  align: z.enum(["left", "center", "right"]).optional(),
  sortable: z.boolean().optional(),
  format: z.enum(["text", "number", "badge"]).optional(),
});
export type UiCardSpecTableColumn = z.infer<typeof uiCardSpecTableColumnSchema>;

export const uiCardSpecTableRowSchema: z.ZodType<
  Record<string, UiCardSpecPrimitive>,
  Record<string, UiCardSpecPrimitive>
> = z
  .custom<Record<string, UiCardSpecPrimitive>>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
    { message: "Expected a table row object" },
  )
  .superRefine((raw, ctx) => {
    rejectForbiddenRawKeys(raw, ctx, "Table row");
  })
  .pipe(z.record(uiCardSpecStateKeySchema, uiCardSpecPrimitiveSchema));
export type UiCardSpecTableRow = z.infer<typeof uiCardSpecTableRowSchema>;

export const uiCardSpecChartDatumSchema = z
  .object({
    label: nonblankString.max(128),
    value: z.number().finite().optional(),
    valueExpr: uiCardSpecExprSchema.optional(),
    tone: uiCardSpecToneSchema.optional(),
  })
  .superRefine((datum, ctx) => {
    if (datum.value === undefined && datum.valueExpr === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Chart datum must provide either value or valueExpr",
      });
    }
  });
export type UiCardSpecChartDatum = z.infer<typeof uiCardSpecChartDatumSchema>;

const baseNodeFields = {
  id: nonblankString.max(128).optional(),
  visibleWhen: uiCardSpecVisibleWhenSchema.optional(),
};

const baseControlFields = {
  ...baseNodeFields,
  stateKey: uiCardSpecStateKeySchema,
  label: nonblankString.max(256),
  description: z.string().optional(),
  disabled: z.boolean().optional(),
};

export const uiCardSpecTextNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("text"),
  content: z.string(),
  variant: z.enum(["body", "muted", "heading", "code"]).optional(),
});
export type UiCardSpecTextNode = z.infer<typeof uiCardSpecTextNodeSchema>;

export const uiCardSpecMetricNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("metric"),
  label: nonblankString.max(256),
  value: z.string(),
  delta: z.string().optional(),
  tone: uiCardSpecToneSchema.optional(),
  caption: z.string().optional(),
});
export type UiCardSpecMetricNode = z.infer<typeof uiCardSpecMetricNodeSchema>;

export const uiCardSpecCalloutNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("callout"),
  title: z.string().optional(),
  content: z.string(),
  tone: uiCardSpecCalloutToneSchema.optional(),
});
export type UiCardSpecCalloutNode = z.infer<typeof uiCardSpecCalloutNodeSchema>;

export const uiCardSpecBadgeNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("badge"),
  label: nonblankString.max(128),
  tone: uiCardSpecToneSchema.optional(),
});
export type UiCardSpecBadgeNode = z.infer<typeof uiCardSpecBadgeNodeSchema>;

export const uiCardSpecDividerNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("divider"),
  label: z.string().optional(),
});
export type UiCardSpecDividerNode = z.infer<typeof uiCardSpecDividerNodeSchema>;

export const uiCardSpecProgressNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("progress"),
  label: z.string().optional(),
  value: z.number().finite().optional(),
  valueExpr: uiCardSpecExprSchema.optional(),
  max: z.number().finite().positive().optional(),
  tone: uiCardSpecToneSchema.optional(),
  caption: z.string().optional(),
});
export type UiCardSpecProgressNode = z.infer<typeof uiCardSpecProgressNodeSchema>;

export const uiCardSpecInputNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("input"),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  maxLength: z.number().int().positive().optional(),
});
export type UiCardSpecInputNode = z.infer<typeof uiCardSpecInputNodeSchema>;

export const uiCardSpecTextareaNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("textarea"),
  placeholder: z.string().optional(),
  rows: z.number().int().positive().max(30).optional(),
  required: z.boolean().optional(),
  maxLength: z.number().int().positive().optional(),
});
export type UiCardSpecTextareaNode = z.infer<typeof uiCardSpecTextareaNodeSchema>;

export const uiCardSpecNumberNodeSchema = z
  .object({
    ...baseControlFields,
    type: z.literal("number"),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    unit: z.string().max(32).optional(),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
  })
  .superRefine((node, ctx) => {
    if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
      ctx.addIssue({
        code: "custom",
        path: ["min"],
        message: "Number node min must be <= max",
      });
    }
  });
export type UiCardSpecNumberNode = z.infer<typeof uiCardSpecNumberNodeSchema>;

export const uiCardSpecSliderNodeSchema = z
  .object({
    ...baseControlFields,
    type: z.literal("slider"),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().finite().positive().optional(),
    unit: z.string().max(32).optional(),
    presets: z.array(uiCardSpecSliderPresetSchema).max(UI_CARD_SPEC_MAX_OPTIONS).optional(),
    required: z.boolean().optional(),
  })
  .superRefine((node, ctx) => {
    if (node.min > node.max) {
      ctx.addIssue({
        code: "custom",
        path: ["min"],
        message: "Slider min must be <= max",
      });
    }
  });
export type UiCardSpecSliderNode = z.infer<typeof uiCardSpecSliderNodeSchema>;

export const uiCardSpecSwitchNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("switch"),
});
export type UiCardSpecSwitchNode = z.infer<typeof uiCardSpecSwitchNodeSchema>;

export const uiCardSpecSelectNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("select"),
  options: z.array(uiCardSpecOptionSchema).min(1).max(UI_CARD_SPEC_MAX_OPTIONS),
  display: z.enum(["select", "segmented"]).optional(),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
});
export type UiCardSpecSelectNode = z.infer<typeof uiCardSpecSelectNodeSchema>;

export const uiCardSpecChoiceNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("choice"),
  multiple: z.boolean().optional(),
  options: z.array(uiCardSpecOptionSchema).min(1).max(UI_CARD_SPEC_MAX_OPTIONS),
  required: z.boolean().optional(),
});
export type UiCardSpecChoiceNode = z.infer<typeof uiCardSpecChoiceNodeSchema>;

export const uiCardSpecDateNodeSchema = z.object({
  ...baseControlFields,
  type: z.literal("date"),
  min: z.string().optional(),
  max: z.string().optional(),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
});
export type UiCardSpecDateNode = z.infer<typeof uiCardSpecDateNodeSchema>;

export const uiCardSpecTableNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("table"),
  columns: z.array(uiCardSpecTableColumnSchema).min(1).max(UI_CARD_SPEC_MAX_TABLE_COLUMNS),
  rows: z.array(uiCardSpecTableRowSchema).max(UI_CARD_SPEC_MAX_TABLE_ROWS),
  searchable: z.boolean().optional(),
  selectableStateKey: uiCardSpecStateKeySchema.optional(),
  emptyText: z.string().optional(),
});
export type UiCardSpecTableNode = z.infer<typeof uiCardSpecTableNodeSchema>;

export const uiCardSpecChartNodeSchema = z.object({
  ...baseNodeFields,
  type: z.literal("chart"),
  chartType: z.enum(["bar", "line", "horizontal_bar"]),
  title: z.string().optional(),
  data: z.array(uiCardSpecChartDatumSchema).min(1).max(UI_CARD_SPEC_MAX_CHART_POINTS),
  valuePrefix: z.string().max(16).optional(),
  valueSuffix: z.string().max(16).optional(),
  height: z.number().int().min(80).max(480).optional(),
});
export type UiCardSpecChartNode = z.infer<typeof uiCardSpecChartNodeSchema>;

export interface UiCardSpecStackNode {
  type: "stack";
  id?: string | undefined;
  visibleWhen?: UiCardSpecVisibleWhen | undefined;
  direction: "vertical" | "horizontal";
  gap?: UiCardSpecGap | undefined;
  align?: "start" | "center" | "end" | "stretch" | undefined;
  justify?: "start" | "center" | "end" | "between" | undefined;
  children: UiCardSpecNode[];
}

export interface UiCardSpecGridNode {
  type: "grid";
  id?: string | undefined;
  visibleWhen?: UiCardSpecVisibleWhen | undefined;
  cols: 1 | 2 | 3 | 4;
  gap?: UiCardSpecGap | undefined;
  children: UiCardSpecNode[];
}

export interface UiCardSpecSectionNode {
  type: "section";
  id?: string | undefined;
  visibleWhen?: UiCardSpecVisibleWhen | undefined;
  title: string;
  description?: string | undefined;
  defaultOpen?: boolean | undefined;
  children: UiCardSpecNode[];
}

export type UiCardSpecNode =
  | UiCardSpecStackNode
  | UiCardSpecGridNode
  | UiCardSpecSectionNode
  | UiCardSpecTextNode
  | UiCardSpecMetricNode
  | UiCardSpecCalloutNode
  | UiCardSpecBadgeNode
  | UiCardSpecDividerNode
  | UiCardSpecProgressNode
  | UiCardSpecInputNode
  | UiCardSpecTextareaNode
  | UiCardSpecNumberNode
  | UiCardSpecSliderNode
  | UiCardSpecSwitchNode
  | UiCardSpecSelectNode
  | UiCardSpecChoiceNode
  | UiCardSpecDateNode
  | UiCardSpecTableNode
  | UiCardSpecChartNode;

export const uiCardSpecStackNodeSchema: z.ZodType<UiCardSpecStackNode> = z.lazy(() =>
  z.object({
    ...baseNodeFields,
    type: z.literal("stack"),
    direction: z.enum(["vertical", "horizontal"]),
    gap: uiCardSpecGapSchema.optional(),
    align: z.enum(["start", "center", "end", "stretch"]).optional(),
    justify: z.enum(["start", "center", "end", "between"]).optional(),
    children: z.array(uiCardSpecNodeSchema),
  }),
);

export const uiCardSpecGridNodeSchema: z.ZodType<UiCardSpecGridNode> = z.lazy(() =>
  z.object({
    ...baseNodeFields,
    type: z.literal("grid"),
    cols: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    gap: uiCardSpecGapSchema.optional(),
    children: z.array(uiCardSpecNodeSchema),
  }),
);

export const uiCardSpecSectionNodeSchema: z.ZodType<UiCardSpecSectionNode> = z.lazy(() =>
  z.object({
    ...baseNodeFields,
    type: z.literal("section"),
    title: nonblankString.max(256),
    description: z.string().optional(),
    defaultOpen: z.boolean().optional(),
    children: z.array(uiCardSpecNodeSchema),
  }),
);

export const uiCardSpecNodeSchema: z.ZodType<UiCardSpecNode> = z.lazy(() =>
  z.union([
    uiCardSpecStackNodeSchema,
    uiCardSpecGridNodeSchema,
    uiCardSpecSectionNodeSchema,
    uiCardSpecTextNodeSchema,
    uiCardSpecMetricNodeSchema,
    uiCardSpecCalloutNodeSchema,
    uiCardSpecBadgeNodeSchema,
    uiCardSpecDividerNodeSchema,
    uiCardSpecProgressNodeSchema,
    uiCardSpecInputNodeSchema,
    uiCardSpecTextareaNodeSchema,
    uiCardSpecNumberNodeSchema,
    uiCardSpecSliderNodeSchema,
    uiCardSpecSwitchNodeSchema,
    uiCardSpecSelectNodeSchema,
    uiCardSpecChoiceNodeSchema,
    uiCardSpecDateNodeSchema,
    uiCardSpecTableNodeSchema,
    uiCardSpecChartNodeSchema,
  ]),
);

function getNodeChildren(node: UiCardSpecNode): readonly UiCardSpecNode[] | undefined {
  if (node.type === "stack" || node.type === "grid" || node.type === "section") {
    return node.children;
  }
  return undefined;
}

export const uiCardSpecPayloadSchema = z
  .object({
    kind: z.literal("spec"),
    title: nonblankString.max(256),
    description: z.string().optional(),
    interactionMode: z.enum(["blocking", "passive"]),
    initialState: uiCardSpecStateSchema.optional(),
    nodes: z.array(uiCardSpecNodeSchema).min(1),
    submitLabel: nonblankString.max(128).optional(),
    dismissLabel: nonblankString.max(128).optional(),
    allowDismiss: z.boolean().optional(),
  })
  .superRefine((payload, ctx) => {
    let totalNodes = 0;
    let maxDepthExceeded = false;

    const visit = (
      nodes: readonly UiCardSpecNode[],
      depth: number,
      pathPrefix: (string | number)[],
    ): void => {
      if (depth > UI_CARD_SPEC_MAX_DEPTH) {
        if (!maxDepthExceeded) {
          maxDepthExceeded = true;
          ctx.addIssue({
            code: "custom",
            path: pathPrefix,
            message: `Spec node tree exceeds maximum nesting depth of ${UI_CARD_SPEC_MAX_DEPTH}`,
          });
        }
        return;
      }
      for (const [index, node] of nodes.entries()) {
        totalNodes += 1;
        if (totalNodes > UI_CARD_SPEC_MAX_NODES) {
          return;
        }
        const children = getNodeChildren(node);
        if (children && children.length > 0) {
          visit(children, depth + 1, [...pathPrefix, index, "children"]);
          if (totalNodes > UI_CARD_SPEC_MAX_NODES) {
            return;
          }
        }
      }
    };

    visit(payload.nodes, 1, ["nodes"]);

    if (totalNodes > UI_CARD_SPEC_MAX_NODES) {
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message: `Spec payload exceeds maximum of ${UI_CARD_SPEC_MAX_NODES} nodes`,
      });
    }

    const byteLength = utf8ByteLength(JSON.stringify(payload));
    if (byteLength > UI_CARD_MAX_SPEC_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: `Spec payload exceeds ${UI_CARD_MAX_SPEC_BYTES} UTF-8 bytes`,
      });
    }
  });
export type UiCardSpecPayload = z.infer<typeof uiCardSpecPayloadSchema>;

export const uiCardSpecSubmissionSchema = z.object({
  kind: z.literal("spec"),
  state: uiCardSpecStateSchema,
  summary: z.string().max(UI_CARD_SPEC_MAX_SUMMARY_LENGTH).optional(),
  action: nonblankString.max(128).optional(),
});
export type UiCardSpecSubmission = z.infer<typeof uiCardSpecSubmissionSchema>;
