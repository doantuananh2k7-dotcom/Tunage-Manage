/* ============================================================================
 * Tanage Privacy Mode Masker for Chat Messages & Sensitive Monetary Values
 * Masks VND currency amounts, shorthand k/tr amounts, and VN phone numbers
 * when Privacy Mode is enabled on the device.
 * ========================================================================== */

export function maskSensitiveChatText(
  text: string,
  privacyMode: boolean,
): string {
  if (!privacyMode || !text) return text;

  return (
    text
      // Mask Vietnamese phone numbers (10-11 digits starting with 0 or +84)
      .replace(/(?:\+84|84|0)(?:[\s.-]?\d){8,9}(?=$|[\s.,;:!?)}\]"'])/g, "09••• •••")
      // Mask formatted VND currency (Unicode-safe boundary after đ / vnđ)
      .replace(
        /\b\d{1,3}(?:[.,]\d{3})+\s*(?:đồng|dong|vnđ|vnd|đ)(?=$|[\s.,;:!?)}\]"'])/gi,
        "•••đ",
      )
      .replace(
        /\b\d{4,9}\s*(?:đồng|dong|vnđ|vnd|đ)(?=$|[\s.,;:!?)}\]"'])/gi,
        "•••đ",
      )
      // Mask shorthand k / tr currency (e.g., 35k, 1.5tr, 2 triệu)
      .replace(
        /\b\d+(?:[.,]\d{1,2})?\s*(?:tr|triệu|trieu|nghìn|nghin|ngàn|ngan|k)(?=$|[\s.,;:!?)}\]"'])/gi,
        "•••",
      )
  );
}

export function maskSensitiveAmount(
  formattedAmount: string,
  privacyMode: boolean,
): string {
  return privacyMode ? "•••đ" : formattedAmount;
}
