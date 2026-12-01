// Delivery fee: $2.00 + $1.20 per km of driving distance, at least $4.00.
export const DELIVERY_BASE_FEE = 2.0;
export const DELIVERY_PER_KM = 1.2;
export const DELIVERY_MIN_FEE = 4.0;

// km may be null when the distance is unknown; the minimum fee applies then.
export function deliveryFee(km) {
  const distance = Number.isFinite(km) && km > 0 ? km : 0;
  const fee = Math.max(DELIVERY_MIN_FEE, DELIVERY_BASE_FEE + DELIVERY_PER_KM * distance);
  return Math.round(fee * 100) / 100;
}
