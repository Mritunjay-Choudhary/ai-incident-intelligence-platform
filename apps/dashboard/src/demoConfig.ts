export function demoApiOrigin(value: unknown) {
  if (typeof value !== 'string') return null
  // Render's default public hostname is a DNS label followed by this suffix.
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com$/.test(value) &&
    new URL(value).origin === value
    ? value
    : null
}
