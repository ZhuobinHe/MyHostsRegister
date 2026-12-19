import { readConfig } from "../config";
import { apiError, isoTimestamp, json, text } from "../response";
import type { Env, HostRecordRow } from "../types";
import { parseIpType, parseOutput } from "../validation";

export async function handleRecords(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const output = parseOutput(url.searchParams.get("output"));
  const txtError = output !== "json";
  if (!output) return apiError(400, "invalid_output", "Output must be txt or json", true);
  const type = parseIpType(url.searchParams.get("type"), true);
  if (!type) return apiError(400, "invalid_type", "Type must be v4, v6, or all", txtError);

  const config = await readConfig(env.DB);
  if (!config.queryEnabled) return apiError(403, "query_disabled", "Host queries are disabled", txtError);
  const now = Math.floor(Date.now() / 1000);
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
      LIMIT ?`,
  );
  const version = type === "v4" ? 4 : 6;
  const bindings = type === "all"
    ? [now, now, config.maxRecordsPerResponse]
    : [now, version, now, version, config.maxRecordsPerResponse];
  const result = await statement.bind(...bindings).all<HostRecordRow>();

  if (output === "txt") {
    const body = result.results.map((record) => `${record.hostname} ${record.ip_address}`).join("\n");
    return text(body ? `${body}\n` : "");
  }
  return json({
    records: result.results.map((record) => ({
      hostname: record.hostname,
      type: record.ip_version === 4 ? "v4" : "v6",
      ip: record.ip_address,
      expires_at: isoTimestamp(record.expires_at),
    })),
  });
}
