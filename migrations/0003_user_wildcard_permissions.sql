CREATE TABLE user_host_permissions_new (
  user_id INTEGER NOT NULL,
  hostname TEXT NOT NULL,
  PRIMARY KEY (user_id, hostname),
  FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE
);

INSERT INTO user_host_permissions_new (user_id, hostname)
SELECT user_id, hostname FROM user_host_permissions;

DROP TABLE user_host_permissions;
ALTER TABLE user_host_permissions_new RENAME TO user_host_permissions;
