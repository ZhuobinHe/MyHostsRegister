var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/auth.ts
function decodeBase64(value) {
  const decoded = atob(value);
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}
__name(decodeBase64, "decodeBase64");
function constantTimeEqual(left, right) {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
__name(constantTimeEqual, "constantTimeEqual");
function verifyPassword(password, storedPassword) {
  const encoder = new TextEncoder();
  return constantTimeEqual(encoder.encode(password), encoder.encode(storedPassword));
}
__name(verifyPassword, "verifyPassword");
function parseBasicCredentials(header) {
  if (!header?.startsWith("Basic ")) return null;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(header.slice(6).trim()));
    const separator = decoded.indexOf(":");
    if (separator < 1) return null;
    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    if (username.length > 128 || password.length > 1024) return null;
    return { username, password };
  } catch {
    return null;
  }
}
__name(parseBasicCredentials, "parseBasicCredentials");
async function authenticate(request, db) {
  const credentials = parseBasicCredentials(request.headers.get("Authorization"));
  if (!credentials) return null;
  const user = await db.prepare("SELECT id, username, password FROM auth_users WHERE username = ? AND enabled = 1").bind(credentials.username).first();
  if (!user || !verifyPassword(credentials.password, user.password)) return null;
  return { id: user.id, username: user.username };
}
__name(authenticate, "authenticate");

// src/response.ts
var NO_STORE_HEADERS = { "Cache-Control": "no-store" };
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...headers
    }
  });
}
__name(json, "json");
function text(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      ...headers
    }
  });
}
__name(text, "text");
function apiError(status, error, message, txtOnly = false, headers = {}) {
  return txtOnly ? text("", status, headers) : json({ error, message }, status, headers);
}
__name(apiError, "apiError");
function isoTimestamp(seconds) {
  return new Date(seconds * 1e3).toISOString().replace(".000Z", "Z");
}
__name(isoTimestamp, "isoTimestamp");

// src/validation.ts
var HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var WILDCARD_LABEL = /^[a-z0-9*](?:[a-z0-9*-]{0,61}[a-z0-9*])?$/;
function normalizeHostname(value) {
  if (value === null) return null;
  const hostname = value.trim().toLowerCase().replace(/\.$/, "");
  if (hostname.length < 1 || hostname.length > 253) return null;
  const labels = hostname.split(".");
  if (labels.some((label) => !HOST_LABEL.test(label))) return null;
  return hostname;
}
__name(normalizeHostname, "normalizeHostname");
function normalizeWhitelistPattern(value) {
  if (value === null) return null;
  const pattern = value.trim().toLowerCase().replace(/\.$/, "");
  if (pattern.length < 1 || pattern.length > 253) return null;
  const labels = pattern.split(".");
  if (labels.some((label) => !WILDCARD_LABEL.test(label))) return null;
  return pattern;
}
__name(normalizeWhitelistPattern, "normalizeWhitelistPattern");
function matchesWhitelistPattern(hostname, pattern) {
  const normalizedPattern = normalizeWhitelistPattern(pattern);
  if (!normalizedPattern) return false;
  if (!normalizedPattern.includes("*")) return hostname === normalizedPattern;
  const regexSource = normalizedPattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${regexSource}$`).test(hostname);
}
__name(matchesWhitelistPattern, "matchesWhitelistPattern");
function compareWhitelistSpecificity(aPattern, bPattern) {
  const aHasWildcard = aPattern.includes("*");
  const bHasWildcard = bPattern.includes("*");
  if (aHasWildcard !== bHasWildcard) return aHasWildcard ? 1 : -1;
  const aLiteralLength = aPattern.replace(/\*/g, "").length;
  const bLiteralLength = bPattern.replace(/\*/g, "").length;
  if (aLiteralLength !== bLiteralLength) return bLiteralLength - aLiteralLength;
  const aWildcardCount = aPattern.length - aLiteralLength;
  const bWildcardCount = bPattern.length - bLiteralLength;
  if (aWildcardCount !== bWildcardCount) return aWildcardCount - bWildcardCount;
  if (aPattern.length !== bPattern.length) return bPattern.length - aPattern.length;
  return aPattern.localeCompare(bPattern);
}
__name(compareWhitelistSpecificity, "compareWhitelistSpecificity");
function selectBestWhitelistMatch(hostname, rows) {
  const matched = rows.map((row) => ({ row, pattern: normalizeWhitelistPattern(row.hostname) })).filter((entry) => {
    return entry.pattern !== null && matchesWhitelistPattern(hostname, entry.pattern);
  }).sort((a, b) => compareWhitelistSpecificity(a.pattern, b.pattern));
  return matched[0]?.row ?? null;
}
__name(selectBestWhitelistMatch, "selectBestWhitelistMatch");
function parseIpType(value, allowAll = false) {
  if (value === "v4" || value === "v6") return value;
  if (allowAll && (value === null || value === "all")) return "all";
  return null;
}
__name(parseIpType, "parseIpType");
function parseOutput(value) {
  if (value === null || value === "txt") return "txt";
  if (value === "json") return "json";
  return null;
}
__name(parseOutput, "parseOutput");
function normalizeIpv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => /^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : -1);
  if (numbers.some((part) => part < 0 || part > 255)) return null;
  return numbers.join(".");
}
__name(normalizeIpv4, "normalizeIpv4");
function normalizeIp(value) {
  if (!value) return null;
  const candidate = value.trim();
  const ipv4 = normalizeIpv4(candidate);
  if (ipv4) return { ip: ipv4, version: 4 };
  if (!candidate.includes(":") || !/^[0-9a-f:.]+$/i.test(candidate)) return null;
  try {
    const hostname = new URL(`http://[${candidate}]/`).hostname;
    if (!hostname.startsWith("[") || !hostname.endsWith("]")) return null;
    return { ip: hostname.slice(1, -1).toLowerCase(), version: 6 };
  } catch {
    return null;
  }
}
__name(normalizeIp, "normalizeIp");

// src/handlers/ip.ts
function handleIp(request) {
  const source = normalizeIp(request.headers.get("CF-Connecting-IP"));
  if (!source) return apiError(400, "invalid_source_ip", "A valid source IP is required", true);
  return text(source.ip);
}
__name(handleIp, "handleIp");

// src/config.ts
var REQUIRED_KEYS = [
  "record_ttl_seconds",
  "registration_enabled",
  "query_enabled",
  "max_records_per_response"
];
var OPTIONAL_KEYS = ["cloudflare_api_token", "cloudflare_zone_id"];
function parsePositiveInteger(value, key) {
  if (!value || !/^\d+$/.test(value)) throw new Error(`Invalid configuration: ${key}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid configuration: ${key}`);
  return parsed;
}
__name(parsePositiveInteger, "parsePositiveInteger");
function parseBoolean(value, key) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`Invalid configuration: ${key}`);
}
__name(parseBoolean, "parseBoolean");
async function readConfig(db) {
  const keys = [...REQUIRED_KEYS, ...OPTIONAL_KEYS];
  const placeholders = keys.map(() => "?").join(",");
  const result = await db.prepare(`SELECT key, value FROM system_config WHERE key IN (${placeholders})`).bind(...keys).all();
  const values = Object.fromEntries(result.results.map((row) => [row.key, row.value]));
  return {
    recordTtlSeconds: parsePositiveInteger(values.record_ttl_seconds, "record_ttl_seconds"),
    registrationEnabled: parseBoolean(values.registration_enabled, "registration_enabled"),
    queryEnabled: parseBoolean(values.query_enabled, "query_enabled"),
    maxRecordsPerResponse: Math.min(
      parsePositiveInteger(values.max_records_per_response, "max_records_per_response"),
      1e4
    ),
    cloudflareApiToken: (values.cloudflare_api_token ?? "").trim(),
    cloudflareZoneId: (values.cloudflare_zone_id ?? "").trim()
  };
}
__name(readConfig, "readConfig");

// src/handlers/records.ts
async function handleRecords(request, env) {
  const url = new URL(request.url);
  const output = parseOutput(url.searchParams.get("output"));
  const txtError = output !== "json";
  if (!output) return apiError(400, "invalid_output", "Output must be txt or json", true);
  const type = parseIpType(url.searchParams.get("type"), true);
  if (!type) return apiError(400, "invalid_type", "Type must be v4, v6, or all", txtError);
  const config = await readConfig(env.DB);
  if (!config.queryEnabled) return apiError(403, "query_disabled", "Host queries are disabled", txtError);
  const now = Math.floor(Date.now() / 1e3);
  const currentVersionClause = type === "all" ? "" : "AND r.ip_version = ?";
  const historyVersionClause = type === "all" ? "" : "AND h.ip_version = ?";
  const statement = env.DB.prepare(
    `SELECT hostname, ip_version, ip_address, expires_at
       FROM (
         SELECT r.hostname AS hostname, r.ip_version, r.ip_address, r.expires_at
           FROM host_records r
          WHERE r.expires_at > ? ${currentVersionClause}
            AND EXISTS (
              SELECT 1
                FROM hostname_whitelist w
               WHERE w.enabled = 1
                 AND r.hostname GLOB RTRIM(LOWER(w.hostname), '.')
            )
         UNION ALL
         SELECT h.hostname || '.old' AS hostname, h.ip_version, h.ip_address, h.expires_at
           FROM host_record_history h
          WHERE h.expires_at > ? ${historyVersionClause}
            AND EXISTS (
              SELECT 1
                FROM hostname_whitelist w
               WHERE w.enabled = 1
                 AND h.hostname GLOB RTRIM(LOWER(w.hostname), '.')
            )
            AND NOT EXISTS (
              SELECT 1
                FROM host_records c
               WHERE c.hostname = h.hostname
                 AND c.ip_version = h.ip_version
                 AND c.ip_address = h.ip_address
            )
       )
      ORDER BY hostname ASC, ip_version ASC, ip_address ASC
      LIMIT ?`
  );
  const version = type === "v4" ? 4 : 6;
  const bindings = type === "all" ? [now, now, config.maxRecordsPerResponse] : [now, version, now, version, config.maxRecordsPerResponse];
  const result = await statement.bind(...bindings).all();
  if (output === "txt") {
    const body = result.results.map((record) => `${record.hostname} ${record.ip_address}`).join("\n");
    return text(body ? `${body}
` : "");
  }
  return json({
    records: result.results.map((record) => ({
      hostname: record.hostname,
      type: record.ip_version === 4 ? "v4" : "v6",
      ip: record.ip_address,
      expires_at: isoTimestamp(record.expires_at)
    }))
  });
}
__name(handleRecords, "handleRecords");

// src/cloudflare.ts
var REQUEST_TIMEOUT_MS = 5e3;
var DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
var CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
function sanitizeReason(reason, apiToken) {
  if (!apiToken) return reason;
  return reason.split(apiToken).join("[redacted]");
}
__name(sanitizeReason, "sanitizeReason");
async function dohMatchesSingleIp(hostname, recordType, dnsType, targetIp, targetVersion) {
  try {
    const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
    const response = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) return false;
    const payload = await response.json();
    const answers = Array.isArray(payload.Answer) ? payload.Answer : [];
    const normalized = answers.filter((entry) => entry.type === dnsType && typeof entry.data === "string").map((entry) => normalizeIp(entry.data ?? null)).filter((parsed) => parsed !== null && parsed.version === targetVersion).map((parsed) => parsed.ip);
    return normalized.length === 1 && normalized[0] === targetIp;
  } catch {
    return false;
  }
}
__name(dohMatchesSingleIp, "dohMatchesSingleIp");
async function cloudflareRequest(url, apiToken, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${apiToken}`);
  if (init.body !== void 0) {
    headers.set("Content-Type", "application/json");
  }
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch {
    return { ok: false, reason: "cloudflare_network_error" };
  }
  if (!response.ok) {
    return { ok: false, reason: `cloudflare_http_${response.status}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, reason: "cloudflare_invalid_response" };
  }
  if (!payload.success) {
    return { ok: false, reason: "cloudflare_api_error" };
  }
  return { ok: true, result: payload.result };
}
__name(cloudflareRequest, "cloudflareRequest");
function modifiedTimestamp(record) {
  if (!record.modified_on) return 0;
  const parsed = Date.parse(record.modified_on);
  return Number.isNaN(parsed) ? 0 : parsed;
}
__name(modifiedTimestamp, "modifiedTimestamp");
function matchesDesiredRecord(record, targetIp, targetVersion, ttl) {
  const parsed = normalizeIp(record.content);
  return parsed !== null && parsed.version === targetVersion && parsed.ip === targetIp && record.proxied === false && record.ttl === ttl;
}
__name(matchesDesiredRecord, "matchesDesiredRecord");
function matchesIpAndDnsOnly(record, targetIp, targetVersion) {
  const parsed = normalizeIp(record.content);
  return parsed !== null && parsed.version === targetVersion && parsed.ip === targetIp && record.proxied === false;
}
__name(matchesIpAndDnsOnly, "matchesIpAndDnsOnly");
async function syncCloudflareDnsRecord(input) {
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
    const listed = await cloudflareRequest(listUrl, apiToken);
    if (!listed.ok) {
      return { status: "failed", reason: sanitizeReason(listed.reason, apiToken) };
    }
    const records = Array.isArray(listed.result) ? [...listed.result] : [];
    const desiredBody = JSON.stringify({
      type: recordType,
      name: input.hostname,
      content: targetIp,
      ttl: input.ttl,
      proxied: false
    });
    if (records.length === 0) {
      const created = await cloudflareRequest(baseRecordsUrl, apiToken, {
        method: "POST",
        body: desiredBody
      });
      if (!created.ok) {
        return { status: "failed", reason: sanitizeReason(created.reason, apiToken) };
      }
      return { status: "synced", action: "created", deleted: 0 };
    }
    records.sort((a, b) => modifiedTimestamp(b) - modifiedTimestamp(a));
    const kept = records.find((record) => matchesDesiredRecord(record, targetIp, input.version, input.ttl)) ?? records.find((record) => matchesIpAndDnsOnly(record, targetIp, input.version)) ?? records[0];
    let action = "noop";
    if (!matchesDesiredRecord(kept, targetIp, input.version, input.ttl)) {
      const updated = await cloudflareRequest(
        `${baseRecordsUrl}/${encodeURIComponent(kept.id)}`,
        apiToken,
        {
          method: "PATCH",
          body: desiredBody
        }
      );
      if (!updated.ok) {
        return { status: "failed", reason: sanitizeReason(updated.reason, apiToken) };
      }
      action = "updated";
    }
    let deleted = 0;
    for (const record of records) {
      if (record.id === kept.id) continue;
      const removed = await cloudflareRequest(
        `${baseRecordsUrl}/${encodeURIComponent(record.id)}`,
        apiToken,
        { method: "DELETE" }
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
__name(syncCloudflareDnsRecord, "syncCloudflareDnsRecord");

// src/handlers/register.ts
var MAX_HISTORY_RECORDS_PER_HOST_VERSION = 10;
async function handleRegister(request, env, user) {
  const url = new URL(request.url);
  const hostname = normalizeHostname(url.searchParams.get("hostname"));
  if (!hostname) return apiError(400, "invalid_hostname", "A valid hostname is required");
  const config = await readConfig(env.DB);
  if (!config.registrationEnabled) {
    return apiError(403, "registration_disabled", "Host registration is disabled");
  }
  const rawIp = url.searchParams.get("ip");
  const hasManualIp = rawIp !== null && rawIp.trim() !== "";
  const target = hasManualIp ? normalizeIp(rawIp) : normalizeIp(request.headers.get("CF-Connecting-IP"));
  if (!target) {
    return hasManualIp ? apiError(400, "invalid_ip", "A valid IP address is required") : apiError(400, "invalid_source_ip", "A valid source IP is required");
  }
  const whitelistRows = await env.DB.prepare(
    `SELECT w.hostname, w.allow_ipv4, w.allow_ipv6, w.sync_cloudflare, w.cloudflare_ttl,
              EXISTS(
                SELECT 1
                  FROM user_host_permissions p
                 WHERE p.user_id = ?
                   AND (p.hostname = w.hostname OR p.hostname = '*')
              ) AS permitted
         FROM hostname_whitelist w
        WHERE w.enabled = 1 AND ? GLOB RTRIM(LOWER(w.hostname), '.')`
  ).bind(user.id, hostname).all();
  const whitelist = selectBestWhitelistMatch(hostname, whitelistRows.results);
  if (!whitelist) return apiError(403, "hostname_not_allowed", "Hostname is not enabled in the whitelist");
  if (!whitelist.permitted) return apiError(403, "registration_forbidden", "User cannot register this hostname");
  if (target.version === 4 && !whitelist.allow_ipv4 || target.version === 6 && !whitelist.allow_ipv6) {
    return apiError(403, "ip_version_not_allowed", "This IP version is not allowed for the hostname");
  }
  const now = Math.floor(Date.now() / 1e3);
  const expiresAt = now + config.recordTtlSeconds;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO host_records (hostname, ip_version, ip_address, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hostname, ip_version) DO UPDATE SET
           ip_address = excluded.ip_address,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`
    ).bind(hostname, target.version, target.ip, now, expiresAt),
    env.DB.prepare(
      `INSERT INTO host_record_history (hostname, ip_version, ip_address, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hostname, ip_version, ip_address) DO UPDATE SET
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`
    ).bind(hostname, target.version, target.ip, now, expiresAt),
    env.DB.prepare(
      `DELETE FROM host_record_history
          WHERE hostname = ?
            AND ip_version = ?
            AND ip_address NOT IN (
              SELECT ip_address
                FROM host_record_history
               WHERE hostname = ? AND ip_version = ?
               ORDER BY updated_at DESC, ip_address ASC
               LIMIT ?
            )`
    ).bind(hostname, target.version, hostname, target.version, MAX_HISTORY_RECORDS_PER_HOST_VERSION)
  ]);
  const payload = {
    hostname,
    type: target.version === 4 ? "v4" : "v6",
    ip: target.ip,
    expires_at: isoTimestamp(expiresAt)
  };
  if (whitelist.sync_cloudflare === 1) {
    const cloudflareSync = await syncCloudflareDnsRecord({
      apiToken: config.cloudflareApiToken,
      zoneId: config.cloudflareZoneId,
      hostname,
      ip: target.ip,
      version: target.version,
      ttl: whitelist.cloudflare_ttl
    });
    return json({ ...payload, cloudflare_sync: cloudflareSync });
  }
  return json(payload);
}
__name(handleRegister, "handleRegister");

// src/handlers/resolve.ts
async function handleResolve(request, env) {
  const url = new URL(request.url);
  const output = parseOutput(url.searchParams.get("output"));
  const txtError = output !== "json";
  if (!output) return apiError(400, "invalid_output", "Output must be txt or json", true);
  const hostname = normalizeHostname(url.searchParams.get("hostname"));
  const type = parseIpType(url.searchParams.get("type"));
  if (!hostname || !type) return apiError(400, "invalid_parameters", "Valid hostname and type are required", txtError);
  const config = await readConfig(env.DB);
  if (!config.queryEnabled) return apiError(403, "query_disabled", "Host queries are disabled", txtError);
  const version = type === "v4" ? 4 : 6;
  const now = Math.floor(Date.now() / 1e3);
  const record = await env.DB.prepare(
    `SELECT r.hostname, r.ip_version, r.ip_address, r.expires_at
         FROM host_records r
        WHERE r.hostname = ? AND r.ip_version = ? AND r.expires_at > ?
          AND EXISTS (
            SELECT 1
              FROM hostname_whitelist w
             WHERE w.enabled = 1
               AND r.hostname GLOB RTRIM(LOWER(w.hostname), '.')
          )`
  ).bind(hostname, version, now).first();
  if (!record) return apiError(404, "record_not_found", "Host IP record not found", txtError);
  if (output === "txt") return text(`${record.ip_address}
`);
  return json({
    hostname: record.hostname,
    type,
    ip: record.ip_address,
    expires_at: isoTimestamp(record.expires_at)
  });
}
__name(handleResolve, "handleResolve");

// src/index.ts
var ROUTES = {
  "/ip": "GET",
  "/register": "POST",
  "/resolve": "GET",
  "/records": "GET"
};
function isTxtQuery(url) {
  return url.pathname === "/ip" || (url.pathname === "/resolve" || url.pathname === "/records") && url.searchParams.get("output") !== "json";
}
__name(isTxtQuery, "isTxtQuery");
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const txtError = isTxtQuery(url);
    try {
      const user = await authenticate(request, env.DB);
      if (!user) {
        const headers = {
          "WWW-Authenticate": 'Basic realm="Host IP Registry", charset="UTF-8"'
        };
        if (!Object.hasOwn(ROUTES, url.pathname)) {
          return new Response("<!doctype html><title>Authentication required</title><p>Authentication required</p>", {
            status: 401,
            headers: {
              ...headers,
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store"
            }
          });
        }
        return apiError(401, "unauthorized", "Authentication required", txtError, headers);
      }
      const expectedMethod = ROUTES[url.pathname];
      if (expectedMethod && request.method !== expectedMethod) {
        return apiError(405, "method_not_allowed", "Request method is not allowed", txtError, {
          Allow: expectedMethod
        });
      }
      if (url.pathname === "/ip") return handleIp(request);
      if (url.pathname === "/register") return handleRegister(request, env, user);
      if (url.pathname === "/resolve") return handleResolve(request, env);
      if (url.pathname === "/records") return handleRecords(request, env);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return apiError(405, "method_not_allowed", "Request method is not allowed", false, { Allow: "GET, HEAD" });
      }
      const assetResponse = await env.ASSETS.fetch(request);
      const response = new Response(assetResponse.body, assetResponse);
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch {
      return apiError(500, "internal_error", "Internal server error", txtError);
    }
  }
};
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
