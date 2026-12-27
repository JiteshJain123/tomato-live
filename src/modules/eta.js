const SPEED_MPS = 20_000 / 3600; // 20 km/h average for a two-wheeler in city traffic
const ROAD_FACTOR = 1.3;         // roads are longer than the straight line
const HANDOVER = 120;            // parking, stairs, doorbell
const PICKUP = 60;               // collecting the bag at the counter
const FIND_RIDER = 120;          // allowance for dispatch to find a rider

const rad = (deg) => (deg * Math.PI) / 180;

export function distanceMeters(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const travelSeconds = (a, b) => (distanceMeters(a, b) * ROAD_FACTOR) / SPEED_MPS;

const pickup = (o) => ({ lat: o.pickup_lat, lng: o.pickup_lng });
const drop = (o) => ({ lat: o.drop_lat, lng: o.drop_lng });

/** Seconds until delivery, or null when there is nothing left to wait for. */
export function etaSeconds(order, riderPos, now = Date.now()) {
  const lastLeg = travelSeconds(pickup(order), drop(order)) + HANDOVER;
  const prep = order.prep_minutes * 60;
  switch (order.status) {
    case 'PLACED':
      return Math.round(prep + FIND_RIDER + PICKUP + lastLeg);
    case 'ACCEPTED': {
      const cooked = (now - new Date(order.accepted_at).getTime()) / 1000;
      return Math.round(Math.max(60, prep - cooked) + FIND_RIDER + PICKUP + lastLeg);
    }
    case 'READY': {
      if (!order.rider_id) return Math.round(FIND_RIDER + PICKUP + lastLeg);
      const toRestaurant = riderPos ? travelSeconds(riderPos, pickup(order)) : FIND_RIDER;
      return Math.round(toRestaurant + PICKUP + lastLeg);
    }
    case 'PICKED_UP':
      return Math.round(riderPos ? travelSeconds(riderPos, drop(order)) + HANDOVER : lastLeg);
    default:
      return null;
  }
}

export function etaFields(order, riderPos, now = Date.now()) {
  const seconds = etaSeconds(order, riderPos, now);
  return {
    eta_seconds: seconds,
    eta_minutes: seconds === null ? null : Math.max(1, Math.round(seconds / 60)),
    eta_at: seconds === null ? null : new Date(now + seconds * 1000).toISOString(),
  };
}
