function isPrivateHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();

  if (normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }

  if (/^10\.\d+\.\d+\.\d+$/.test(normalized)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(normalized)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(normalized)) return true;

  return false;
}

export function assertPublicWebhookBaseUrl(serverUrl: string, provider: "plivo" | "exotel"): void {
  let parsed: URL;

  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error(`SERVER_URL is invalid. Set it to your public ${provider} webhook base URL.`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `${provider} outbound calling requires a public HTTPS SERVER_URL. ` +
      `Current value "${serverUrl}" is not valid. Use ngrok or a deployed URL.`
    );
  }

  if (isPrivateHostname(parsed.hostname)) {
    throw new Error(
      `${provider} outbound calling requires a public HTTPS SERVER_URL. ` +
      `Current value "${serverUrl}" points to a local/private machine. Use ngrok or a deployed URL.`
    );
  }
}
