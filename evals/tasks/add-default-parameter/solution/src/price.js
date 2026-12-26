/** Cents as text: 1250 is "12.50 EUR", or another currency when one is given. */
export function formatPrice(cents, currency = "EUR") {
  return `${(cents / 100).toFixed(2)} ${currency}`;
}
