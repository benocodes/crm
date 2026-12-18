-- [[CHN1069]] D11 ([[CHN1066]] 1066.22): which installed connector owns a connection, and what it can do. Both are NULL for a built-in connection (`google`), whose
-- capabilities are derived on read from its grants. A connector connection's `provider` is its provider id (a key onto `connection_providers`, which the connect unit adds
-- the row to); the unique live `(provider, account_id)` index is unchanged. `connector` follows the id rule of a connector (1 to 32 characters, lower case, a letter first);
-- `capabilities` is a JSON array like `granted_scopes`; a row holds both or neither.

ALTER TABLE connections ADD COLUMN connector TEXT CONSTRAINT connections_connector CHECK (connector IS NULL OR (length(connector) BETWEEN 1 AND 32 AND substr(connector, 1, 1) GLOB '[a-z]' AND connector NOT GLOB '*[^a-z0-9-]*'));

ALTER TABLE connections ADD COLUMN capabilities TEXT CONSTRAINT connections_capabilities CHECK (capabilities IS NULL OR (json_valid(capabilities) AND json_type(capabilities) = 'array')) CONSTRAINT connections_connector_capabilities CHECK ((connector IS NULL) = (capabilities IS NULL));
