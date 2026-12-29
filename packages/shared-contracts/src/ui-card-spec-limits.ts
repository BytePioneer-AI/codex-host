export const UI_CARD_SPEC_LIMITS = Object.freeze({
  maxPayloadBytes: 192 * 1024,
  maxNodes: 120,
  maxNestingDepth: 8,
  maxStateKeys: 96,
  maxOptions: 64,
  maxTableColumns: 16,
  maxTableRows: 250,
  maxChartPoints: 72,
  maxExprChars: 384,
} as const);
