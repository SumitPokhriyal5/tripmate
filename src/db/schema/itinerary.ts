import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  time,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

import { destinations } from "./destinations";
import {
  activityCategoryEnum,
  itineraryChangeSourceEnum,
  type ActivityCategory,
} from "./enums";
import { createdAt, timestamps } from "./helpers";
import { MAX_TRIP_DAYS, trips } from "./trips";
import { profiles } from "./users";

/**
 * Text compared byte by byte (COLLATE "C").
 *
 * Fractional-indexing keys like "Zz" < "a0" < "a0V" < "a1" are ordered by
 * character code, exactly like JavaScript's string comparison. Postgres's
 * default locale collation sorts case-insensitively first ("a0" before "Zz"),
 * which would silently scramble activity order.
 */
const orderKey = customType<{ data: string }>({
  dataType: () => `text COLLATE "C"`,
});

// ─── Days ─────────────────────────────────────────────────────────────

/**
 * One fixed slot per trip day. The calendar date is derived, never stored:
 * trip.start_date + (day_number - 1). Reordering days moves activities
 * between slots; day numbers themselves never change.
 */
export const itineraryDays = pgTable(
  "itinerary_days",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    dayNumber: integer("day_number").notNull(),

    title: varchar("title", { length: 150 }),

    description: text("description"),

    ...timestamps,
  },
  (table) => [
    // Also serves "all days of trip X" (trip_id is the leading column).
    uniqueIndex("itinerary_days_trip_day_unique").on(
      table.tripId,
      table.dayNumber,
    ),

    // Target of the composite FK from activities (see below).
    unique("itinerary_days_id_trip_unique").on(table.id, table.tripId),

    check(
      "itinerary_days_day_number_range",
      sql`${table.dayNumber} between 1 and ${sql.raw(String(MAX_TRIP_DAYS))}`,
    ),
    check(
      "itinerary_days_description_length",
      sql`char_length(${table.description}) <= 2000`,
    ),
  ],
).enableRLS();

// ─── Activities ───────────────────────────────────────────────────────

export const activities = pgTable(
  "activities",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    /**
     * Denormalized from the day so Realtime can filter by trip_id and RLS can
     * check membership without a join. The composite FK below guarantees it
     * always matches the day's trip.
     */
    tripId: uuid("trip_id").notNull(),

    dayId: uuid("day_id").notNull(),

    /** Reviewed with destinations.ts (batch 5). */
    destinationId: uuid("destination_id").references(() => destinations.id, {
      onDelete: "set null",
    }),

    title: varchar("title", { length: 150 }).notNull(),

    description: text("description"),

    category: activityCategoryEnum("category").notNull().default("other"),

    locationName: varchar("location_name", { length: 200 }),

    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),

    /** Local wall-clock time at the destination, e.g. "09:00:00". */
    startTime: time("start_time"),
    endTime: time("end_time"),

    /** In the trip currency's smallest unit (paise for INR). */
    estimatedCostMinor: bigint("estimated_cost_minor", { mode: "number" }),

    /** Fractional-indexing key; sort ascending within a day. */
    position: orderKey("position").notNull(),

    /** True when Gemini produced it; shown with an "AI estimate" label. */
    aiGenerated: boolean("ai_generated").notNull().default(false),

    /** Optimistic lock for single-activity edits. */
    version: integer("version").notNull().default(1),

    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    ...timestamps,
  },
  (table) => [
    // The activity's trip_id must equal its day's trip_id.
    foreignKey({
      name: "activities_day_trip_fk",
      columns: [table.dayId, table.tripId],
      foreignColumns: [itineraryDays.id, itineraryDays.tripId],
    }).onDelete("cascade"),

    // Ordered activities of a day; also blocks two items at the same position.
    uniqueIndex("activities_day_position_unique").on(
      table.dayId,
      table.position,
    ),

    // Realtime filters, RLS checks, whole-itinerary reads.
    index("activities_trip_idx").on(table.tripId),

    check("activities_title_not_blank", sql`length(trim(${table.title})) > 0`),
    check(
      "activities_description_length",
      sql`char_length(${table.description}) <= 2000`,
    ),
    check(
      "activities_cost_non_negative",
      sql`${table.estimatedCostMinor} >= 0`,
    ),
    check("activities_time_order", sql`${table.endTime} > ${table.startTime}`),
    check(
      "activities_coordinates_both_or_neither",
      sql`(${table.latitude} is null) = (${table.longitude} is null)`,
    ),
    check(
      "activities_latitude_range",
      sql`${table.latitude} between -90 and 90`,
    ),
    check(
      "activities_longitude_range",
      sql`${table.longitude} between -180 and 180`,
    ),
    check("activities_version_positive", sql`${table.version} >= 1`),
  ],
).enableRLS();

// ─── Version history ──────────────────────────────────────────────────

/** Bump when the snapshot shape changes; restore upgrades older formats. */
export const ITINERARY_SNAPSHOT_SCHEMA_VERSION = 1;

export type ItinerarySnapshotActivity = {
  /** Kept so a restore can update rows in place, preserving votes and comments. */
  id: string;
  title: string;
  description: string | null;
  category: ActivityCategory;
  locationName: string | null;
  latitude: number | null;
  longitude: number | null;
  startTime: string | null;
  endTime: string | null;
  estimatedCostMinor: number | null;
  position: string;
  aiGenerated: boolean;
  destinationId: string | null;
};

export type ItinerarySnapshot = {
  schemaVersion: typeof ITINERARY_SNAPSHOT_SCHEMA_VERSION;
  days: {
    dayNumber: number;
    title: string | null;
    description: string | null;
    activities: ItinerarySnapshotActivity[];
  }[];
};

/**
 * Append-only history. Invariant: every itinerary change bumps
 * trips.itinerary_version and inserts the matching row here in the SAME
 * transaction, so the newest version always equals the live state.
 * Restoring never deletes history: it writes a new version.
 */
export const itineraryVersions = pgTable(
  "itinerary_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    versionNumber: integer("version_number").notNull(),

    source: itineraryChangeSourceEnum("source").notNull(),

    /** Set only when source = 'restore'. */
    restoredFromVersion: integer("restored_from_version"),

    snapshot: jsonb("snapshot").$type<ItinerarySnapshot>().notNull(),

    changeDescription: text("change_description"),

    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    ...createdAt,
  },
  (table) => [
    // Also serves "history of trip X, newest first".
    uniqueIndex("itinerary_versions_trip_version_unique").on(
      table.tripId,
      table.versionNumber,
    ),

    check(
      "itinerary_versions_version_positive",
      sql`${table.versionNumber} >= 1`,
    ),
    check(
      "itinerary_versions_restore_source",
      sql`(${table.source} = 'restore') = (${table.restoredFromVersion} is not null)`,
    ),
    check(
      "itinerary_versions_restore_from_earlier",
      sql`${table.restoredFromVersion} < ${table.versionNumber}`,
    ),
  ],
).enableRLS();

// ─── Inferred types ───────────────────────────────────────────────────

export type ItineraryDay = typeof itineraryDays.$inferSelect;
export type NewItineraryDay = typeof itineraryDays.$inferInsert;
export type Activity = typeof activities.$inferSelect;
export type NewActivity = typeof activities.$inferInsert;
export type ItineraryVersion = typeof itineraryVersions.$inferSelect;
export type NewItineraryVersion = typeof itineraryVersions.$inferInsert;
