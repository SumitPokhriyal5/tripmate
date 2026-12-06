import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

import {
  expenseCategoryEnum,
  expenseScopeEnum,
  expenseSplitMethodEnum,
} from "./enums";
import { createdAt, timestamps } from "./helpers";
import { activities } from "./itinerary";
import { trips } from "./trips";
import { profiles } from "./users";

/*
 * Money rules for this file:
 * - Every amount is in the trip currency's smallest unit (paise for INR).
 * - References to who paid or owes use ON DELETE RESTRICT: financial records
 *   never disappear because a profile was deleted. Account deletion
 *   anonymises such profiles instead (auth phase).
 * - Balances are never stored. They are computed from expenses, splits and
 *   settlements.
 * - "Shared splits sum to the amount" and "personal expenses have no splits"
 *   are enforced by deferred constraint triggers in a custom SQL migration.
 */

// ─── Expenses ─────────────────────────────────────────────────────────

/**
 * An actual expense (estimates live on activities).
 * - personal: private to `paidBy`, no splits, no split method.
 * - shared:   visible to all members, split among them, split method set.
 */
export const expenses = pgTable(
  "expenses",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    /** Optional link for "estimated vs actual" per activity (same trip; checked by the service). */
    activityId: uuid("activity_id").references(() => activities.id, {
      onDelete: "set null",
    }),

    title: varchar("title", { length: 150 }).notNull(),

    description: text("description"),

    category: expenseCategoryEnum("category")
      .notNull()
      .default("miscellaneous"),

    scope: expenseScopeEnum("scope").notNull().default("personal"),

    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),

    /** Must be a trip member when written (checked by the service). */
    paidBy: uuid("paid_by")
      .notNull()
      .references(() => profiles.id, { onDelete: "restrict" }),

    /** How the split was entered; null for personal expenses. */
    splitMethod: expenseSplitMethodEnum("split_method"),

    /** Calendar day the money was spent, supplied by the app in the user's timezone. */
    expenseDate: date("expense_date", { mode: "string" }).notNull(),

    /** Optimistic lock: concurrent edits conflict instead of overwriting. */
    version: integer("version").notNull().default(1),

    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    ...timestamps,
  },
  (table) => [
    // "Recent expenses" for a trip; also narrows per-trip totals by category.
    index("expenses_trip_date_idx").on(table.tripId, table.expenseDate),
    // Per-person balances; also used by the RESTRICT check when a profile is deleted.
    index("expenses_paid_by_idx").on(table.paidBy),
    index("expenses_activity_idx").on(table.activityId),

    check("expenses_title_not_blank", sql`length(trim(${table.title})) > 0`),
    check(
      "expenses_description_length",
      sql`char_length(${table.description}) <= 2000`,
    ),
    check("expenses_amount_positive", sql`${table.amountMinor} > 0`),
    check(
      "expenses_split_method_matches_scope",
      sql`(${table.scope} = 'shared') = (${table.splitMethod} is not null)`,
    ),
    check("expenses_version_positive", sql`${table.version} >= 1`),
  ],
).enableRLS();

// ─── Splits ───────────────────────────────────────────────────────────

/**
 * Each member's final share of a shared expense. Replaced as a set when the
 * expense is edited, so rows are never updated (created_at only).
 */
export const expenseSplits = pgTable(
  "expense_splits",
  {
    expenseId: uuid("expense_id")
      .notNull()
      .references(() => expenses.id, { onDelete: "cascade" }),

    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "restrict" }),

    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),

    ...createdAt,
  },
  (table) => [
    primaryKey({
      name: "expense_splits_pkey",
      columns: [table.expenseId, table.userId],
    }),
    index("expense_splits_user_idx").on(table.userId),

    check("expense_splits_amount_positive", sql`${table.amountMinor} > 0`),
  ],
).enableRLS();

// ─── Settlements ──────────────────────────────────────────────────────

/**
 * A real payment between two members ("Rahul paid Sumit ₹400").
 * Balance of a member = paid for shared expenses − own shares
 *                       + settlements paid − settlements received.
 */
export const settlements = pgTable(
  "settlements",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),

    fromUserId: uuid("from_user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "restrict" }),

    toUserId: uuid("to_user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "restrict" }),

    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),

    settledOn: date("settled_on", { mode: "string" }).notNull(),

    note: varchar("note", { length: 200 }),

    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),

    ...timestamps,
  },
  (table) => [
    index("settlements_trip_date_idx").on(table.tripId, table.settledOn),
    index("settlements_from_user_idx").on(table.fromUserId),
    index("settlements_to_user_idx").on(table.toUserId),

    check("settlements_amount_positive", sql`${table.amountMinor} > 0`),
    check(
      "settlements_different_users",
      sql`${table.fromUserId} <> ${table.toUserId}`,
    ),
  ],
).enableRLS();

// ─── Inferred types ───────────────────────────────────────────────────

export type Expense = typeof expenses.$inferSelect;
export type NewExpense = typeof expenses.$inferInsert;
export type ExpenseSplit = typeof expenseSplits.$inferSelect;
export type NewExpenseSplit = typeof expenseSplits.$inferInsert;
export type Settlement = typeof settlements.$inferSelect;
export type NewSettlement = typeof settlements.$inferInsert;
