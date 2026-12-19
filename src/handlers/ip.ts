import { apiError, text } from "../response";
import { normalizeIp } from "../validation";

export function handleIp(request: Request): Response {
  const source = normalizeIp(request.headers.get("CF-Connecting-IP"));
  if (!source) return apiError(400, "invalid_source_ip", "A valid source IP is required", true);
  return text(source.ip);
}
