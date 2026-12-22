/** Keeps `value` in a map of what was asked a moment ago. One with more than `max` entries starts again, so it never grows without end. */
export function keep<K, V>(map: Map<K, V>, key: K, value: V, max = 10_000): void {
  if (map.size > max) map.clear();
  map.set(key, value);
}
