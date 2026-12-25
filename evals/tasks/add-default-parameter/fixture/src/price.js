/** Cents as text: 1250 is "12.50 EUR". */
export function formatPrice(cents) {
  return `${(cents / 100).toFixed(2)} EUR`;
}
