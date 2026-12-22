import { BadRequestException, Type as NestType, applyDecorators } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * Cursor (keyset) pagination — issue #593.
 *
 * Offset pagination (`skip`) makes Postgres walk and discard every skipped
 * row, which gets slow on large, append-heavy tables such as
 * `analytics_events`, `notifications` and `admin_audit_logs`. Cursor
 * pagination instead remembers the last row returned and asks for rows
 * strictly after it, so every page costs the same.
 *
 *   request:  { cursor?, limit? }
 *   response: { items, nextCursor }   — nextCursor is null on the last page
 *
 * The cursor is opaque to clients: a base64url-encoded `(sortValue, id)`
 * pair. `id` breaks ties between rows that share a sort value, so pages
 * never skip or repeat rows.
 */

export const DEFAULT_CURSOR_PAGE_LIMIT = 20;
export const MAX_CURSOR_PAGE_LIMIT = 100;
const MAX_CURSOR_LENGTH = 512;

/** Query field for an opaque pagination cursor. */
export function CursorField() {
  return applyDecorators(
    ApiPropertyOptional({
      description:
        'Opaque cursor from the previous page\'s `nextCursor`. Send it empty (`?cursor=`) ' +
        'to request the first page in cursor mode; omit it to use legacy page/limit pagination.',
      type: String,
      maxLength: MAX_CURSOR_LENGTH,
    }),
    IsOptional(),
    IsString(),
    MaxLength(MAX_CURSOR_LENGTH),
  );
}

export class CursorPaginationQueryDto {
  @CursorField()
  cursor?: string;

  @ApiPropertyOptional({
    description: `Number of items per page (1 to ${MAX_CURSOR_PAGE_LIMIT})`,
    default: DEFAULT_CURSOR_PAGE_LIMIT,
    minimum: 1,
    maximum: MAX_CURSOR_PAGE_LIMIT,
    type: Number,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_CURSOR_PAGE_LIMIT)
  limit?: number = DEFAULT_CURSOR_PAGE_LIMIT;
}

export interface CursorPage<T> {
  items: T[];
  /** Cursor for the next page, or null when this is the last page. */
  nextCursor: string | null;
}

/** Swagger shape of a {@link CursorPage}. */
export class CursorPageDto {
  @ApiProperty({ type: 'array', items: { type: 'object' } })
  items!: unknown[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as `cursor` to fetch the next page; null on the last page.',
  })
  nextCursor!: string | null;
}

/**
 * Documents an endpoint that returns `{ items, nextCursor }` when called with
 * `cursor`. Pass the item model class to document the items precisely.
 */
export function ApiCursorPaginatedResponse(model?: NestType<unknown>, description?: string) {
  return ApiOkResponse({
    description:
      description ??
      'With `cursor` (cursor mode): `{ items, nextCursor }`. Without it: the legacy page/limit response.',
    schema: {
      type: 'object',
      required: ['items', 'nextCursor'],
      properties: {
        items: {
          type: 'array',
          items: model ? { $ref: `#/components/schemas/${model.name}` } : { type: 'object' },
        },
        nextCursor: { type: 'string', nullable: true, example: 'eyJ2IjoiMjAyNi0xMi0wMVQwMDowMDowMC4wMDBaIiwidCI6ImQiLCJpIjoiYWJjIn0' },
      },
    },
  });
}

// ------------------------------------------------------------
// Cursor encoding
// ------------------------------------------------------------

export type CursorSortValue = Date | string | number;
export type CursorDirection = 'asc' | 'desc';

export interface DecodedCursor {
  value: CursorSortValue;
  id: string;
}

interface CursorPayload {
  /** Sort value (ISO string for dates). */
  v: string | number;
  /** Value type: d = Date, s = string, n = number. */
  t: 'd' | 's' | 'n';
  /** Row id (tiebreaker). */
  i: string;
}

export function encodeCursor(value: CursorSortValue, id: string): string {
  const payload: CursorPayload =
    value instanceof Date
      ? { v: value.toISOString(), t: 'd', i: id }
      : typeof value === 'number'
        ? { v: value, t: 'n', i: id }
        : { v: value, t: 's', i: id };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Decode a client cursor. Throws 400 for anything that was not issued by {@link encodeCursor}. */
export function decodeCursor(cursor: string): DecodedCursor {
  const invalid = () => new BadRequestException('Invalid pagination cursor');
  let payload: Partial<CursorPayload>;
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!payload || typeof payload !== 'object' || typeof payload.i !== 'string' || !payload.i) {
    throw invalid();
  }

  switch (payload.t) {
    case 'd': {
      const date = new Date(String(payload.v));
      if (typeof payload.v !== 'string' || Number.isNaN(date.getTime())) throw invalid();
      return { value: date, id: payload.i };
    }
    case 'n':
      if (typeof payload.v !== 'number' || !Number.isFinite(payload.v)) throw invalid();
      return { value: payload.v, id: payload.i };
    case 's':
      if (typeof payload.v !== 'string') throw invalid();
      return { value: payload.v, id: payload.i };
    default:
      throw invalid();
  }
}

// ------------------------------------------------------------
// Prisma helper
// ------------------------------------------------------------

export interface CursorQueryArgs {
  /** Keyset condition to AND with the caller's own filters (empty on the first page). */
  where: Record<string, unknown>;
  /** `[{ [sortField]: direction }, { id: direction }]` */
  orderBy: Record<string, CursorDirection>[];
  /** One more than the page size, to detect whether another page exists. */
  take: number;
}

export interface CursorPaginateOptions {
  /** Column the list is ordered by (must also be the value encoded in the cursor). */
  sortField: string;
  direction?: CursorDirection;
  defaultLimit?: number;
  maxLimit?: number;
}

/** Clamp a requested page size to `[1, maxLimit]`. */
export function normalizeCursorLimit(
  limit: number | undefined,
  defaultLimit = DEFAULT_CURSOR_PAGE_LIMIT,
  maxLimit = MAX_CURSOR_PAGE_LIMIT,
): number {
  const parsed = Number(limit ?? defaultLimit);
  if (!Number.isFinite(parsed)) return defaultLimit;
  return Math.min(maxLimit, Math.max(1, Math.floor(parsed)));
}

/** Keyset condition selecting rows strictly after `cursor` in the given order. */
export function buildCursorWhere(
  sortField: string,
  cursor: DecodedCursor | null,
  direction: CursorDirection = 'desc',
): Record<string, unknown> {
  if (!cursor) return {};
  const op = direction === 'desc' ? 'lt' : 'gt';
  return {
    OR: [
      { [sortField]: { [op]: cursor.value } },
      { [sortField]: cursor.value, id: { [op]: cursor.id } },
    ],
  };
}

/**
 * Run a cursor-paginated query.
 *
 * `fetch` receives the keyset `where`, the `orderBy` and the `take` to use
 * and must return rows in that order — typically:
 *
 *   cursorPaginate(query, { sortField: 'createdAt' }, ({ where, orderBy, take }) =>
 *     prisma.notification.findMany({ where: { AND: [filters, where] }, orderBy, take }),
 *   );
 */
export async function cursorPaginate<T extends { id: string }>(
  query: { cursor?: string | null; limit?: number },
  options: CursorPaginateOptions,
  fetch: (args: CursorQueryArgs) => Promise<T[]>,
): Promise<CursorPage<T>> {
  const direction = options.direction ?? 'desc';
  const limit = normalizeCursorLimit(query.limit, options.defaultLimit, options.maxLimit);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;

  const rows = await fetch({
    where: buildCursorWhere(options.sortField, cursor, direction),
    orderBy: [{ [options.sortField]: direction }, { id: direction }],
    take: limit + 1,
  });

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor((last as Record<string, unknown>)[options.sortField] as CursorSortValue, last.id)
      : null;

  return { items, nextCursor };
}

/** True when the request opted into cursor mode (`cursor` present, even empty). */
export function isCursorRequest(query: { cursor?: string | null }): boolean {
  return query.cursor !== undefined && query.cursor !== null;
}
