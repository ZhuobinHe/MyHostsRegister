import { normalizeIp } from "./validation";

export interface CloudflareSyncInput {
  apiToken: string;
  zoneId: string;
  hostname: string;
  ip: string;
  version: 4 | 6;
  ttl: number;
}

export interface CloudflareSyncResult {
  status: "synced" | "skipped" | "failed";
  action?: "created" | "updated" | "noop";
  deleted?: number;
  reason?: string;
}

interface DohResponse {
  Answer?: Array<{
    type?: number;
    data?: string;
  }>;
}

interface CloudflareDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
  modified_on?: string;
}

interface CloudflareApiResponse<T> {
  success: boolean;
  result?: T;
}

const REQUEST_TIMEOUT_MS = 5000;
const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

function sanitizeReason(reason: string, apiToken: string): string {
  if (!apiToken) return reason;
  return reason.split(apiToken).join("[redacted]");
}

async function dohMatchesSingleIp(
  hostname: string,
  recordType: "A" | "AAAA",
  dnsType: 1 | 28,
  targetIp: string,
  targetVersion: 4 | 6,
): Promise<boolean> {
  try {
    const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
    const response = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const payload = (await response.json()) as DohResponse;
    const answers = Array.isArray(payload.Answer) ? payload.Answer : [];
    const normalized = answers
      .filter((entry) => entry.type === dnsType && typeof entry.data === "string")
      .map((entry) => normalizeIp(entry.data ?? null))
      .filter((parsed): parsed is { ip: string; version: 4 | 6 } => parsed !== null && parsed.version === targetVersion)
      .map((parsed) => parsed.ip);
    return normalized.length === 1 && normalized[0] === targetIp;
  } catch {
    return false;
  }
}

async function cloudflareRequest<T>(
  url: string,
  apiToken: string,
  init: RequestInit = {},
): Promise<{ ok: true; result: T } | { ok: false; reason: string }> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${apiToken}`);
  if (init.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "cloudflare_network_error" };
  }

  if (!response.ok) {
    return { ok: false, reason: `cloudflare_http_${response.status}` };
  }

  let payload: CloudflareApiResponse<T>;
  try {
    payload = (await response.json()) as CloudflareApiResponse<T>;
  } catch {
    return { ok: false, reason: "cloudflare_invalid_response" };
  }

  if (!payload.success) {
    return { ok: false, reason: "cloudflare_api_error" };
  }

  return { ok: true, result: payload.result as T };
}

function modifiedTimestamp(record: CloudflareDnsRecord): number {
  if (!record.modified_on) return 0;
  const parsed = Date.parse(record.modified_on);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function matchesDesiredRecord(
  record: CloudflareDnsRecord,
  targetIp: string,
  targetVersion: 4 | 6,
  ttl: number,
): boolean {
  const parsed = normalizeIp(record.content);
  return parsed !== null && parsed.version === targetVersion && parsed.ip === targetIp && record.proxied === false && record.ttl === ttl;
}

function matchesIpAndDnsOnly(
  record: CloudflareDnsRecord,
  targetIp: string,
  targetVersion: 4 | 6,
): boolean {
  const parsed = normalizeIp(record.content);
  return parsed !== null && parsed.version === targetVersion && parsed.ip === targetIp && record.proxied === false;
}

export async function syncCloudflareDnsRecord(input: CloudflareSyncInput): Promise<CloudflareSyncResult> {
  const apiToken = input.apiToken.trim();
  const zoneId = input.zoneId.trim();
  if (!apiToken || !zoneId) {
    return { status: "failed", reason: "cloudflare_not_configured" };
  }

  const recordType = input.version === 4 ? "A" : "AAAA";
  const dnsType = input.version === 4 ? 1 : 28;
  const normalizedTarget = normalizeIp(input.ip);
  const targetIp = normalizedTarget?.ip ?? input.ip;

  try {
    if (await dohMatchesSingleIp(input.hostname, recordType, dnsType, targetIp, input.version)) {
      return { status: "skipped", reason: "dns_up_to_date" };
    }

    const baseRecordsUrl = `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records`;
    const listUrl = `${baseRecordsUrl}?type=${recordType}&name=${encodeURIComponent(input.hostname)}`;
    const listed = await cloudflareRequest<CloudflareDnsRecord[]>(listUrl, apiToken);
    if (!listed.ok) {
      return { status: "failed", reason: sanitizeReason(listed.reason, apiToken) };
    }

    const records = Array.isArray(listed.result) ? [...listed.result] : [];
    const desiredBody = JSON.stringify({
      type: recordType,
      name: input.hostname,
      content: targetIp,
      ttl: input.ttl,
      proxied: false,
    });

    if (records.length === 0) {
      const created = await cloudflareRequest<CloudflareDnsRecord>(baseRecordsUrl, apiToken, {
        method: "POST",
        body: desiredBody,
      });
      if (!created.ok) {
        return { status: "failed", reason: sanitizeReason(created.reason, apiToken) };
      }
      return { status: "synced", action: "created", deleted: 0 };
    }

    records.sort((a, b) => modifiedTimestamp(b) - modifiedTimestamp(a));
    const kept =
      records.find((record) => matchesDesiredRecord(record, targetIp, input.version, input.ttl)) ??
      records.find((record) => matchesIpAndDnsOnly(record, targetIp, input.version)) ??
      records[0]!;

    let action: "updated" | "noop" = "noop";
    if (!matchesDesiredRecord(kept, targetIp, input.version, input.ttl)) {
      const updated = await cloudflareRequest<CloudflareDnsRecord>(
        `${baseRecordsUrl}/${encodeURIComponent(kept.id)}`,
        apiToken,
        {
          method: "PATCH",
          body: desiredBody,
        },
      );
      if (!updated.ok) {
        return { status: "failed", reason: sanitizeReason(updated.reason, apiToken) };
      }
      action = "updated";
    }

    let deleted = 0;
    for (const record of records) {
      if (record.id === kept.id) continue;
      const removed = await cloudflareRequest<unknown>(
        `${baseRecordsUrl}/${encodeURIComponent(record.id)}`,
        apiToken,
        { method: "DELETE" },
      );
      if (!removed.ok) {
        return { status: "failed", reason: sanitizeReason(removed.reason, apiToken) };
      }
      deleted += 1;
    }

    if (action === "noop" && deleted === 0) {
      return { status: "skipped", action: "noop", deleted: 0, reason: "already_synced" };
    }

    return { status: "synced", action, deleted };
  } catch {
    return { status: "failed", reason: "cloudflare_unexpected_error" };
  }
}
