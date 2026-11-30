---
'@vibase/server-d1': minor
---

An instance on the built-in sign-in (Better Auth) with no owner can be claimed over HTTP. `GET /auth/claim` answers `{"claimable": true|false}`; `POST /auth/claim` with the JSON body `{"email": "..."}` answers `201 {"url", "expires_at"}`, an owner invitation link for that address (valid 7 days, returned once, never emailed). It needs no token, a new claim replaces any pending owner invitation (including one `setup` or `owner-reset` printed), and it answers `409 already_claimed` once an owner exists. An owner invitation issued by the instance itself (the claim, `setup`, `bootstrap` or `owner-reset`) can now only make the first owner: accepting it while an owner exists fails and creates nothing. Invitations an owner creates, co-owners included, are unchanged.
