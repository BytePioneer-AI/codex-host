export const HARNESS_THINKING_OPTION_ID_MAX_LENGTH = 128;

export function isValidHarnessThinkingOptionId(id: string): boolean {
  return (
    id.length <= HARNESS_THINKING_OPTION_ID_MAX_LENGTH &&
    /\S/u.test(id) &&
    !/\p{Cc}/u.test(id) &&
    // Unicode mode combines valid UTF-16 pairs before checking for lone surrogates.
    !/[\uD800-\uDFFF]/u.test(id)
  );
}
