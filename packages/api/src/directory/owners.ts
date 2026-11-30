// What "this organisation has an owner" means, in one place ([[CORE733]] D2, D4): a live `owner` membership, of any provider. A pending owner invitation is not an owner.
import { sql, type SqlBool } from 'kysely'

/**
 * The owner count of the CRM database, one row `{owners}`. The Worker's browser claim, bootstrap and `setup` run this text (the remote one through `wrangler d1 execute`, so it takes no parameter: a D1
 * deployment is one organisation).
 */
export const OWNERS_SQL = "select count(*) as owners from memberships where role = 'owner' and deleted_at is null"

/** The same definition as a commit-time condition for a unit that is about to create the first owner ([[CORE733]] D4): true while the organisation has no live owner. */
export const noLiveOwner = (organizationId: string) =>
  sql<SqlBool>`not exists (select 1 from "memberships" where "memberships"."organization_id" = ${organizationId} and "memberships"."role" = 'owner' and "memberships"."deleted_at" is null)`
