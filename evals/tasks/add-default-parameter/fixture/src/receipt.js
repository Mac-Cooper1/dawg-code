import { formatPrice } from "./price.js";

/** One line of a till receipt. The till only takes euros. */
export function receiptLine(item) {
  return `${item.name.padEnd(20, ".")} ${formatPrice(item.cents)}`;
}
