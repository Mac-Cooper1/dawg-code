import { formatPrice } from "./price.js";

/**
 * The text of an invoice: `{ customer, currency, items: [{ name, cents }] }`.
 * An invoice without a currency is in euros.
 */
export function invoiceText(invoice) {
  const total = invoice.items.reduce((sum, item) => sum + item.cents, 0);
  const names = invoice.items.map((item) => item.name).join(", ");
  return `Invoice for ${invoice.customer}: ${names}. Total ${formatPrice(total, invoice.currency)}`;
}
