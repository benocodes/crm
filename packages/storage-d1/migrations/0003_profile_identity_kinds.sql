-- CORE721 D1, D15 (CORE726): the six public profile kinds. Insert-only: `identities` takes any kind that has a row here
-- (`identities_kind_fk`), so a new kind is rows, never a rebuild. It ships with the code that normalises these kinds;
-- profile values get no CHECK (D6).
INSERT INTO identity_kinds (kind) VALUES ('linkedin'), ('x'), ('github'), ('instagram'), ('facebook'), ('tiktok');
