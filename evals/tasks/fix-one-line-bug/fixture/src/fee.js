const FREE_MINUTES = 15;
const CENTS_PER_HOUR = 250;
const MAX_CENTS = 1500;

/** The price in cents of a visit of `minutes` whole minutes. */
export function parkingFee(minutes) {
  if (minutes <= FREE_MINUTES) return 0;
  const hours = Math.floor(minutes / 60);
  return Math.min(hours * CENTS_PER_HOUR, MAX_CENTS);
}
