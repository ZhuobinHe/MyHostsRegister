import { syncCloudflareDnsRecord } from "../cloudflare";
import { readConfig } from "../config";
import { apiError, isoTimestamp, json } from "../response";
import type { AuthUser, Env } from "../types";
import { normalizeHostname, normalizeIp, selectBestWhitelistMatch } from "../validation";

interface WhitelistRow {
  hostname: string;
  allow_ipv4: number;
  allow_ipv6: number;
  sync_cloudflare: number;
  cloudflare_ttl: number;
  permitted: number;
}

const MAX_HISTORY_RECORDS_PER_HOST_VERSION = 10;

export async function handleRegister(request: Request, env: Env, user: AuthUser): Promise<Response> {
  const url = new URL(request.url);
  const hostname = normalizeHostname(url.searchParams.get("hostname"));
  if (!hostname) return apiError(400, "invalid_hostname", "A valid hostname is required");

  const config = await readConfig(env.DB);
  if (!config.registrationEnabled) {
    return apiError(403, "registration_disabled", "Host registration is disabled");
  }

  const rawIp = url.searchParams.get("ip");
  const hasManualIp = rawIp !== null && rawIp.trim() !== "";
  const target = hasManualIp
    ? normalizeIp(rawIp)
    : normalizeIp(request.headers.get("CF-Connecting-IP"));
  if (!target) {
    return hasManualIp
      ? apiError(400, "invalid_ip", "A valid IP address is required")
      : apiError(400, "invalid_source_ip", "A valid source IP is required");
  }

  const whitelistRows = await env.DB
    .prepare(
      `SELECT w.hostname, w.allow_ipv4, w.allow_ipv6, w.sync_cloudflare, w.cloudflare_ttl,
              EXISTS(
                SELECT 1
                  FROM user_host_permissions p
                 WHERE p.user_id = ?
                   AND (p.hostname = w.hostname OR p.hostname = '*')
              ) AS permitted
         FROM hostname_whitelist w
        WHERE w.enabled = 1 AND ? GLOB RTRIM(LOWER(w.hostname), '.')`,
    )
    .bind(user.id, hostname)
    .all<WhitelistRow>();
  const whitelist = selectBestWhitelistMatch(hostname, whitelistRows.results);
  if (!whitelist) return apiError(403, "hostname_not_allowed", "Hostname is not enabled in the whitelist");
  if (!whitelist.permitted) return apiError(403, "registration_forbidden", "User cannot register this hostname");
  if ((target.version === 4 && !whitelist.allow_ipv4) || (target.version === 6 && !whitelist.allow_ipv6)) {
    return apiError(403, "ip_version_not_allowed", "This IP version is not allowed for the hostname");
  }

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + config.recordTtlSeconds;
  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO host_records (hostname, ip_version, ip_address, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hostname, ip_version) DO UPDATE SET
           ip_address = excluded.ip_address,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .bind(hostname, target.version, target.ip, now, expiresAt),
    env.DB
      .prepare(
        `INSERT INTO host_record_history (hostname, ip_version, ip_address, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hostname, ip_version, ip_address) DO UPDATE SET
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .bind(hostname, target.version, target.ip, now, expiresAt),
    env.DB
      .prepare(
        `DELETE FROM host_record_history
          WHERE hostname = ?
            AND ip_version = ?
            AND ip_address NOT IN (
              SELECT ip_address
                FROM host_record_history
               WHERE hostname = ? AND ip_version = ?
               ORDER BY updated_at DESC, ip_address ASC
               LIMIT ?
            )`,
      )
      .bind(hostname, target.version, hostname, target.version, MAX_HISTORY_RECORDS_PER_HOST_VERSION),
  ]);

  const payload = {
    hostname,
    type: target.version === 4 ? "v4" : "v6",
    ip: target.ip,
    expires_at: isoTimestamp(expiresAt),
  };

  if (whitelist.sync_cloudflare === 1) {
    const cloudflareSync = await syncCloudflareDnsRecord({
      apiToken: config.cloudflareApiToken,
      zoneId: config.cloudflareZoneId,
      hostname,
      ip: target.ip,
      version: target.version,
      ttl: whitelist.cloudflare_ttl,
    });
    return json({ ...payload, cloudflare_sync: cloudflareSync });
  }

  return json(payload);
}
