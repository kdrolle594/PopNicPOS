import { getDrivingKm } from './routing.js';
import { haversineMeters } from '../../shared/geo.js';
import { deliveryFee } from '../../shared/deliveryFee.js';

// The restaurant's location, from RESTAURANT_LAT / RESTAURANT_LNG.
export function restaurantLocation(env = process.env) {
  const lat = Number(env.RESTAURANT_LAT);
  const lng = Number(env.RESTAURANT_LNG);
  if (env.RESTAURANT_LAT == null || env.RESTAURANT_LNG == null) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

let warnedNoLocation = false;

// Driving km from the restaurant (straight line when ORS is unavailable) and
// the fee for it. Without a restaurant location the minimum fee applies.
export async function quoteDelivery(dest, { getKm = getDrivingKm, env = process.env } = {}) {
  const origin = restaurantLocation(env);
  if (!origin) {
    if (!warnedNoLocation) {
      console.warn('RESTAURANT_LAT/RESTAURANT_LNG not set — charging the minimum delivery fee');
      warnedNoLocation = true;
    }
    return { km: null, fee: deliveryFee(null), source: 'none' };
  }
  let km = await getKm(origin, dest);
  let source = 'road';
  if (km == null) {
    km = haversineMeters(origin, dest) / 1000;
    source = 'straight';
  }
  km = Math.round(km * 100) / 100;
  return { km, fee: deliveryFee(km), source };
}
