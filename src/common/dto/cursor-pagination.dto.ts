import { applyDecorators, BadRequestException, Type as NestType } from '@nestjs/common';
import {
  ApiExtraModels,
  ApiOkResponse,
  ApiProperty,
  ApiPropertyOptional,
  getSchemaPath,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * Shared cursor (keyset) pagination (Issue #593).
 *
 * Offset pagination (`skip`) gets slower the deeper a client pages because
 * Postgres still has to walk every skipped row. Keyset pagination instead
 * resumes from the last row returned, using an index on (sortField, id):
 *
 *   GET /notifications?limit=20                  → { items, nextCursor }
 *   GET /notifications?limit=20&cursor=<next>     → next page
 *
 * `nextCursor` is null on the last page. Cursors are opaque base64url tokens;
 * clients must not build or parse them.
 */

export const CURSOR_DEFAULT_LIMIT = 20;
export const CURSOR_MAX_LIMIT = 100;

export class CursorPaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Opaque cursor from the previous page\'s `nextCursor`. Omit for the first page.',
    type: String,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiPropertyOptional({
    description: `Number of items per page (1 to ${CURSOR_MAX_LIMIT})`,
    default: CURSOR_DEFAULT_LIMIT,
    minimum: 1,
    maximum: CURSOR_MAX_LIMIT,
    type: Number,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(CURSOR_MAX_LIMIT)
  limit?: number = CURSOR_DEFAULT_LIMIT;
}

/** Swagger shape of a cursor page; `items` is narrowed per endpoint. */
export class CursorPageDto<T = unknown> {
  @ApiProperty({ isArray: true, description: 'Items on this page, newest first' })
  items!: T[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as `cursor` to fetch the next page; null when there are no more items',
  })
  nextCursor!: string | null;
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Documents a `{ items, nextCursor }` response in Swagger. Pass the item DTO
 * when one exists; otherwise items are documented as generic objects.
 */
export function ApiCursorPaginatedResponse(item?: NestType<unknown>, description?: string) {
  const items = item ? { $ref: getSchemaPath(item) } : { type: 'object' };
  return applyDecorators(
    ApiExtraModels(CursorPageDto, ...(item ? [item] : [])),
    ApiOkResponse({
      description: description ?? 'Cursor-paginated list',
      schema: {
        allOf: [
          { $ref: getSchemaPath(CursorPageDto) },
          { properties: { items: { type: 'array', items } } },
        ],
      },
    }),
  );
}

interface DecodedCursor {
  /** Sort value of the last row on the previous page (ISO date string). */
  v: string;
  /** id of the last row on the previous page — tie-breaker. */
  id: string;
}

export function encodeCursor(sortValue: Date | string, id: string): string {
  const v = sortValue instanceof Date ? sortValue.toISOString() : String(sortValue);
  return Buffer.from(JSON.stringify({ v, id } satisfies DecodedCursor)).toString('base64url');
}

export function decodeCursor(cursor: string): DecodedCursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      parsed &&
      typeof parsed.v === 'string' &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0 &&
      !Number.isNaN(new Date(parsed.v).getTime())
    ) {
      return { v: parsed.v, id: parsed.id };
    }
  } catch {
    /* fall through */
  }
  throw new BadRequestException('Invalid pagination cursor');
}

export function normalizeCursorLimit(
  limit: number | undefined,
  maxLimit = CURSOR_MAX_LIMIT,
  defaultLimit = CURSOR_DEFAULT_LIMIT,
): number {
  const parsed = Number(limit);
  if (!Number.isFinite(parsed)) return Math.min(defaultLimit, maxLimit);
  return Math.min(maxLimit, Math.max(1, Math.floor(parsed)));
}

// `where` / `orderBy` are typed loosely so they can be spread into any
// model's findMany() without per-model generics.
export interface CursorQueryArgs {
  /** Keyset condition to AND with the endpoint's own filters (undefined on page 1). */
  where: any;
  orderBy: any[];
  /** One extra row is fetched to tell whether another page exists. */
  take: number;
}

/**
 * Prisma arguments for a newest-first keyset page over (sortField, id).
 * The table should have an index leading with `sortField` for this to be
 * an index range scan.
 */
export function buildCursorQuery(
  sortField: string,
  cursor: string | undefined,
  limit: number,
): CursorQueryArgs {
  let where: any;
  if (cursor) {
    const { v, id } = decodeCursor(cursor);
    const sortValue = new Date(v);
    where = {
      OR: [
        { [sortField]: { lt: sortValue } },
        { [sortField]: sortValue, id: { lt: id } },
      ],
    };
  }
  return {
    where,
    orderBy: [{ [sortField]: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  };
}

/** Trim the look-ahead row and compute `nextCursor`. */
export function toCursorPage<T extends { id: string }>(
  rows: T[],
  limit: number,
  sortField: keyof T & string,
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(last[sortField] as unknown as Date | string, last.id) : null;
  return { items, nextCursor };
}

/**
 * `{ cursor, limit } -> { items, nextCursor }` in one call:
 *
 *   return paginateByCursor(
 *     { cursor: query.cursor, limit: query.limit, sortField: 'createdAt' },
 *     (args) => this.prisma.notification.findMany({
 *       ...args,
 *       where: { AND: [where, args.where ?? {}] },
 *     }),
 *   );
 */
export async function paginateByCursor<T extends { id: string }>(
  params: {
    cursor?: string;
    limit?: number;
    sortField: keyof T & string;
    maxLimit?: number;
    defaultLimit?: number;
  },
  fetch: (args: CursorQueryArgs) => Promise<T[]>,
): Promise<CursorPage<T>> {
  const limit = normalizeCursorLimit(params.limit, params.maxLimit, params.defaultLimit);
  const args = buildCursorQuery(params.sortField, params.cursor, limit);
  const rows = await fetch(args);
  return toCursorPage(rows, limit, params.sortField);
}

/** AND the keyset condition onto an endpoint's own filters. */
export function withCursorWhere<W extends object>(where: W, cursorWhere: CursorQueryArgs['where']): W {
  return cursorWhere ? ({ AND: [where, cursorWhere] } as unknown as W) : where;
}
