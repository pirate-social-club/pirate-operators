/** 12:36, or 1:02:36 from an hour on. */
export function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds)), pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60) % 60, hours = Math.floor(whole / 3600);
  return (hours ? `${hours}:${pad(minutes)}` : String(minutes)) + `:${pad(whole % 60)}`;
}
