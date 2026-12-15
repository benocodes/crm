-- [[API1032]] D7: the conditions of a webhook subscription. `conditions` is one JSON object, `{"where"?: {...}, "becomes"?: {...}}`, each a map of a field name to one condition string or a list of
-- them in the list filter grammar; NULL means none, which is every subscription that existed before this migration. One column, so a later key (`changed`) needs no migration.

ALTER TABLE webhook_subscriptions ADD COLUMN conditions TEXT CONSTRAINT webhook_subscriptions_conditions CHECK (conditions IS NULL OR json_valid(conditions));
