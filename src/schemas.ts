import { z } from "zod";
import { CONDITION_LABELS, type ListingCondition } from "./browser.js";
import { DRAFT_STATUSES, ITEM_STATUSES, LISTING_DRAFT_STATUSES } from "./store.js";

export const itemStatus = z.enum(ITEM_STATUSES);
export const draftStatus = z.enum(DRAFT_STATUSES);
export const listingStatus = z.enum(LISTING_DRAFT_STATUSES);
export const condition = z.enum(Object.keys(CONDITION_LABELS) as [ListingCondition, ...ListingCondition[]]);
export const threadId = z.string().regex(/^\d{1,32}$/, "thread_id must be digits");
export const id = z.string().min(1).max(64);

const price = z.number().nonnegative().nullable().optional();
const text = (max: number) => z.string().max(max).nullable().optional();

/** Input of `save_item` and body of `POST /api/v1/items`. */
export const saveItemShape = {
  id: id.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: text(5000),
  asking_price: price,
  min_price: price,
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
  pickup_area: text(200),
  notes: text(5000),
  fb_listing_url: text(500),
  status: itemStatus.optional(),
};

export const saveItemBody = z.strictObject(saveItemShape);
export const listItemsQuery = z.object({ status: itemStatus.optional() });
export const listDraftsQuery = z.object({ status: draftStatus.optional(), thread_id: threadId.optional() });
export const listListingsQuery = z.object({ status: listingStatus.optional(), item_id: id.optional() });
