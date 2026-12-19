CREATE TABLE host_records_new (
  hostname TEXT NOT NULL,
  ip_version INTEGER NOT NULL CHECK (ip_version IN (4, 6)),
  ip_address TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (hostname, ip_version)
);

INSERT INTO host_records_new (hostname, ip_version, ip_address, updated_at, expires_at)
SELECT hostname, ip_version, ip_address, updated_at, expires_at FROM host_records;

DROP TABLE host_records;
ALTER TABLE host_records_new RENAME TO host_records;

CREATE INDEX idx_host_records_expires_at ON host_records(expires_at);
