import { sql } from "drizzle-orm";
import {
  bigint,
  char,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

import { invitationStatusEnum, tripRoleEnum } from "./enums";
import { timestamps } from "./helpers";
import { profiles, type TravelPreferences } from "./users";

/** Longest trip we allow, in days. Bounds AI generation cost per trip. */
export const MAX_TRIP_DAYS = 30;

// ─── Trips ────────────────────────────────────────────────────────────

/**
 * A trip. Access is controlled entirely through trip_members:
 * `createdBy` is history only and is never used for permissions.
 */
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    name: varchar("name", { length: 150 }).notNull(),

    description: text("description"),

    destinationName: varchar("destination_name", { length: 150 }).notNull(),

    /** ISO 3166-1 alpha-2, e.g. "IN". Powers flags and "countries visited". */
    destinationCountry: char("destination_country", { length: 2 }),

    /**
     * Calendar dates ("2026-12-15"), not moments in time, so they can never
     * shift by a day across timezones. Both null = trip not scheduled yet.
     */
    startDate: date("start_date", { mode: "string" }),
    endDate: date("end_date", { mode: "string" }),

    /** Headcount for planning; can exceed the number of app members. */
    numberOfTravelers: integer("number_of_travelers").notNull().default(1),

    /** In the currency's smallest unit (paise for INR). Null = no budget set. */
    budgetMinor: bigint("budget_minor", { mode: "number" }),

    /** ISO 4217. Every amount in this trip uses this one currency. */
    currency: char("currency", { length: 3 }).notNull().default("INR"),

    /** Prefilled from the creator's profile, then editable per trip. */
    preferences: jsonb("preferences")
      .$type<TravelPreferences>()
      .notNull()
      .default(sql`'{}'::jsonb`),

    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    /** Optimistic-concurrency counter; its design is reviewed in batch 3. */
    itineraryVersion: integer("itinerary_version").notNull().default(0),

    ...timestamps,
  },
  (table) => [
    index("trips_created_by_idx").on(table.createdBy),

    check("trips_name_not_blank", sql`length(trim(${table.name})) > 0`),
    check(
      "trips_destination_name_not_blank",
      sql`length(trim(${table.destinationName})) > 0`,
    ),
    check(
      "trips_description_length",
      sql`char_length(${table.description}) <= 2000`,
    ),
    check(
      "trips_destination_country_format",
      sql`${table.destinationCountry} ~ '^[A-Z]{2}$'`,
    ),
    check("trips_currency_format", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "trips_number_of_travelers_range",
      sql`${table.numberOfTravelers} between 1 and 50`,
    ),
    check("trips_budget_non_negative", sql`${table.budgetMinor} >= 0`),
    check(
      "trips_dates_both_or_neither",
      sql`(${table.startDate} is null) = (${table.endDate} is null)`,
    ),
    check("trips_dates_order", sql`${table.endDate} >= ${table.startDate}`),
    // date - date = whole days; < 30 allows 30 calendar days inclusive.
    check(
      "trips_max_length",
      sql`${table.endDate} - ${table.startDate} < ${sql.raw(String(MAX_TRIP_DAYS))}`,
    ),
  ],
).enableRLS();

// ─── Members ──────────────────────────────────────────────────────────

/**
 * Who can access a trip, and with what role. The single source of truth
 * for permissions: every RLS policy asks "what is my row here?"
 *
 * Trip creation inserts the trip and the owner's membership in ONE
 * transaction. "At least one owner" is enforced by the ownership-transfer
 * and account-deletion flows; "at most one" by the partial index below.
 */
export const tripMembers = pgTable(
  "trip_members",
  {
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),

    role: tripRoleEnum("role").notNull().default("viewer"),

    addedBy: uuid("added_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    ...timestamps,
  },
  (table) => [
    // Also serves "all members of trip X" lookups (trip_id is the leading column).
    primaryKey({
      name: "trip_members_pkey",
      columns: [table.tripId, table.userId],
    }),

    // "All trips of user Y": the dashboard query and most RLS checks.
    index("trip_members_user_idx").on(table.userId),

    uniqueIndex("trip_members_one_owner_per_trip")
      .on(table.tripId)
      .where(sql`${table.role} = 'owner'`),
  ],
).enableRLS();

// ─── Invitations ──────────────────────────────────────────────────────

/**
 * Two kinds:
 * - Email invite (email set): single-use, for one person.
 * - Link invite (email null): multi-use until it expires or is revoked.
 *
 * "Expired" is derived: status = 'pending' AND expires_at < now().
 */
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    /** Lowercased before saving. Null for link invites. */
    email: varchar("email", { length: 255 }),

    role: tripRoleEnum("role").notNull().default("viewer"),

    /** SHA-256 of the token in the invite URL; the raw token is never stored. */
    tokenHash: text("token_hash")
      .notNull()
      .unique("invitations_token_hash_unique"),

    status: invitationStatusEnum("status").notNull().default("pending"),

    invitedBy: uuid("invited_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),

    ...timestamps,
  },
  (table) => [
    index("invitations_trip_idx").on(table.tripId),

    // Re-inviting refreshes the existing pending invite instead of duplicating it.
    uniqueIndex("invitations_one_pending_per_email")
      .on(table.tripId, table.email)
      .where(sql`${table.status} = 'pending' and ${table.email} is not null`),

    // "Pending invitations for my email", shown after sign-in.
    index("invitations_pending_email_idx")
      .on(table.email)
      .where(sql`${table.status} = 'pending'`),

    check("invitations_role_not_owner", sql`${table.role} <> 'owner'`),
    check(
      "invitations_email_lowercase",
      sql`${table.email} = lower(${table.email})`,
    ),
    check(
      "invitations_expiry_after_creation",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
).enableRLS();

// ─── Inferred types ───────────────────────────────────────────────────

export type Trip = typeof trips.$inferSelect;
export type NewTrip = typeof trips.$inferInsert;
export type TripMember = typeof tripMembers.$inferSelect;
export type NewTripMember = typeof tripMembers.$inferInsert;
export type Invitation = typeof invitations.$inferSelect;
export type NewInvitation = typeof invitations.$inferInsert;
