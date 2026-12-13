export async function drawRoomActivity(drawSparkline) {
  const response = await fetch("/rooms/activity");
  if (!response.ok) throw new Error("Room stats unavailable");
  const { hours, days } = await response.json();
  for (const [prefix, buckets] of [["h", hours], ["d", days]]) {
    for (const metric of ["active_rooms", "messages", "events"]) {
      const values = buckets.map(row => row[metric]);
      const peak = metric === "active_rooms";
      const total = peak ? Math.max(0, ...values) : values.reduce((sum, n) => sum + n, 0);
      drawSparkline(prefix + "-" + metric, values, total, peak);
    }
  }
}
