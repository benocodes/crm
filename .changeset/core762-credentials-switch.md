---
'@vibase/server-d1': minor
---

A connected mailbox's sealed refresh token is now read and written in the control database. Connecting writes it there first and takes it back if the rest of the connect fails; deleting a connection removes it once the delete has committed; token rotation happens there too. The table of the same name in the CRM database is no longer used.

**Reinstall, do not upgrade.** The database schema changed in genesis in this release. An install made before this version must be reinstalled, not upgraded (an upgrade reports nothing to apply and runs the new code on the old schema), and its mailboxes connected again.
