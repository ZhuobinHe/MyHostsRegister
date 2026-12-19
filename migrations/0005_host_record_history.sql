CREATE TABLE host_record_history (
  hostname TEXT NOT NULL,
  ip_version INTEGER NOT NULL CHECK (ip_version IN (4, 6)),
  ip_address TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (hostname, ip_version, ip_address)
);

CREATE INDEX idx_host_record_history_lookup
  ON host_record_history(hostname, ip_version, updated_at DESC);

CREATE INDEX idx_host_record_history_expires_at
  ON host_record_history(expires_at);
