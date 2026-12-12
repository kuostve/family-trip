// GPS 距離計算：Haversine 公式（公里）
export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// 對 pois[] 依距離中心點排序，回傳附帶 distKm 的新陣列（不改原陣列）
export function sortByDistance(pois, lat, lng) {
  return pois
    .map((p) => ({ ...p, distKm: haversineKm(lat, lng, p.lat, p.lng) }))
    .sort((a, b) => a.distKm - b.distKm);
}

// 距離顯示：1km 內用公尺，其餘公里一位小數
export function formatDistance(km) {
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(1)} km`;
}

export const CATEGORIES = ["全部", "好看", "好玩", "好買", "當地人才知道"];
