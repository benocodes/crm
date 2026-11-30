-- Connector settings ([[CHN737]] D1): one row per setting of a connector, in the control-plane database. A secret's `value` is its sealed text and `key_version` the CREDENTIALS_KEY_VERSION that sealed it
-- ([[CHN737]] D3). Names are checked by the code against the connector's definition, not here, so a new connector needs no migration. A setting changes in place; the history is `control_audit`.
CREATE TABLE connector_settings (
  connector TEXT NOT NULL
    CONSTRAINT connector_settings_connector_length CHECK (length(connector) BETWEEN 1 AND 32)
    CONSTRAINT connector_settings_connector_lowercase CHECK (connector = lower(connector)),
  name TEXT NOT NULL,
  value TEXT NOT NULL CONSTRAINT connector_settings_value CHECK (length(value) > 0),
  secret INTEGER NOT NULL CONSTRAINT connector_settings_secret CHECK (secret IN (0, 1)),
  key_version INTEGER,
  organization_id TEXT NOT NULL
    CONSTRAINT connector_settings_organization_id_uuid CHECK (length(organization_id) = 36 AND organization_id NOT GLOB '*[^0-9a-f-]*' AND substr(organization_id, 9, 1) = '-' AND substr(organization_id, 14, 1) = '-' AND substr(organization_id, 19, 1) = '-' AND substr(organization_id, 24, 1) = '-'),
  updated_at TEXT NOT NULL CONSTRAINT connector_settings_updated_at_timestamp CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) = updated_at, 0)),
  updated_by TEXT NOT NULL
    CONSTRAINT connector_settings_updated_by_uuid CHECK (length(updated_by) = 36 AND updated_by NOT GLOB '*[^0-9a-f-]*' AND substr(updated_by, 9, 1) = '-' AND substr(updated_by, 14, 1) = '-' AND substr(updated_by, 19, 1) = '-' AND substr(updated_by, 24, 1) = '-'),
  -- `key_version IS NOT NULL` is spelled out: a CHECK that evaluates to NULL passes, so `key_version >= 1` alone would let a secret through without one.
  CONSTRAINT connector_settings_key_version CHECK ((secret = 1 AND key_version IS NOT NULL AND key_version >= 1) OR (secret = 0 AND key_version IS NULL)),
  PRIMARY KEY (connector, name)
) STRICT;
