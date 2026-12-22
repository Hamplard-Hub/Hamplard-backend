import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CursorPaginationQueryDto,
  CursorQueryArgs,
  MAX_CURSOR_PAGE_LIMIT,
  buildCursorWhere,
  cursorPaginate,
  decodeCursor,
  encodeCursor,
  isCursorRequest,
  normalizeCursorLimit,
} from './cursor-pagination.dto';

interface Row {
  id: string;
  createdAt: Date;
}

/**
 * Minimal in-memory stand-in for `prisma.x.findMany` that understands the
 * keyset `where` / `orderBy` / `take` produced by `cursorPaginate`.
 */
function fakeFindMany(rows: Row[]) {
  return jest.fn(async ({ where, orderBy, take }: CursorQueryArgs) => {
    const direction = Object.values(orderBy[0])[0];
    const sign = direction === 'desc' ? -1 : 1;
    const sorted = [...rows].sort(
      (a, b) =>
        sign * (a.createdAt.getTime() - b.createdAt.getTime()) ||
        sign * a.id.localeCompare(b.id),
    );

    const or = (where as any).OR as any[] | undefined;
    const filtered = or
      ? sorted.filter((row) => {
          const [strict, tie] = or;
          const op = Object.keys(strict.createdAt)[0];
          const value: Date = strict.createdAt[op];
          const cmp = (x: number, y: number) => (op === 'lt' ? x < y : x > y);
          if (cmp(row.createdAt.getTime(), value.getTime())) return true;
          return (
            row.createdAt.getTime() === tie.createdAt.getTime() &&
            (op === 'lt' ? row.id < tie.id[op] : row.id > tie.id[op])
          );
        })
      : sorted;

    return filtered.slice(0, take);
  });
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute));

describe('cursor pagination helper (Issue #593)', () => {
  describe('encodeCursor / decodeCursor', () => {
    it('round-trips date, string and number sort values', () => {
      expect(decodeCursor(encodeCursor(at(5), 'row-1'))).toEqual({ value: at(5), id: 'row-1' });
      expect(decodeCursor(encodeCursor('b', 'row-2'))).toEqual({ value: 'b', id: 'row-2' });
      expect(decodeCursor(encodeCursor(42, 'row-3'))).toEqual({ value: 42, id: 'row-3' });
    });

    it('produces a URL-safe opaque string', () => {
      expect(encodeCursor(at(1), 'a/b+c')).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it.each([
      'not-a-cursor',
      Buffer.from('{"v":"x","t":"d","i":"1"}').toString('base64url'),
      Buffer.from('{"v":1,"t":"n"}').toString('base64url'),
      Buffer.from('{"v":1,"t":"z","i":"1"}').toString('base64url'),
      Buffer.from('null').toString('base64url'),
    ])('rejects a tampered or malformed cursor (%s) with 400', (cursor) => {
      expect(() => decodeCursor(cursor)).toThrow(BadRequestException);
    });
  });

  describe('buildCursorWhere', () => {
    it('is empty on the first page', () => {
      expect(buildCursorWhere('createdAt', null)).toEqual({});
    });

    it('selects rows strictly after the cursor, breaking ties on id', () => {
      expect(buildCursorWhere('createdAt', { value: at(3), id: 'r3' }, 'desc')).toEqual({
        OR: [{ createdAt: { lt: at(3) } }, { createdAt: at(3), id: { lt: 'r3' } }],
      });
      expect(buildCursorWhere('createdAt', { value: at(3), id: 'r3' }, 'asc')).toEqual({
        OR: [{ createdAt: { gt: at(3) } }, { createdAt: at(3), id: { gt: 'r3' } }],
      });
    });
  });

  describe('normalizeCursorLimit', () => {
    it('defaults and clamps the page size', () => {
      expect(normalizeCursorLimit(undefined)).toBe(20);
      expect(normalizeCursorLimit(0)).toBe(1);
      expect(normalizeCursorLimit(10_000)).toBe(MAX_CURSOR_PAGE_LIMIT);
      expect(normalizeCursorLimit(500, 50, 200)).toBe(200);
      expect(normalizeCursorLimit(Number.NaN, 50)).toBe(50);
    });
  });

  describe('cursorPaginate', () => {
    // 7 rows; r2/r3/r4 share a timestamp to exercise the id tiebreaker.
    const rows: Row[] = [
      { id: 'r1', createdAt: at(1) },
      { id: 'r2', createdAt: at(2) },
      { id: 'r3', createdAt: at(2) },
      { id: 'r4', createdAt: at(2) },
      { id: 'r5', createdAt: at(5) },
      { id: 'r6', createdAt: at(6) },
      { id: 'r7', createdAt: at(7) },
    ];

    it('requests limit + 1 rows ordered by the sort field then id', async () => {
      const fetch = fakeFindMany(rows);

      await cursorPaginate({ limit: 3 }, { sortField: 'createdAt' }, fetch);

      expect(fetch).toHaveBeenCalledWith({
        where: {},
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 4,
      });
    });

    it('walks every row exactly once across pages, newest first', async () => {
      const fetch = fakeFindMany(rows);
      const seen: string[] = [];
      let cursor: string | null = '';
      let pages = 0;

      while (cursor !== null) {
        const page = await cursorPaginate({ cursor, limit: 2 }, { sortField: 'createdAt' }, fetch);
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
        pages += 1;
      }

      expect(seen).toEqual(['r7', 'r6', 'r5', 'r4', 'r3', 'r2', 'r1']);
      expect(pages).toBe(4);
    });

    it('supports ascending order', async () => {
      const fetch = fakeFindMany(rows);
      const first = await cursorPaginate(
        { limit: 4 },
        { sortField: 'createdAt', direction: 'asc' },
        fetch,
      );
      const second = await cursorPaginate(
        { cursor: first.nextCursor!, limit: 4 },
        { sortField: 'createdAt', direction: 'asc' },
        fetch,
      );

      expect(first.items.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r4']);
      expect(second.items.map((r) => r.id)).toEqual(['r5', 'r6', 'r7']);
      expect(second.nextCursor).toBeNull();
    });

    it('returns nextCursor null when the page is not full', async () => {
      const page = await cursorPaginate({ limit: 50 }, { sortField: 'createdAt' }, fakeFindMany(rows));

      expect(page.items).toHaveLength(7);
      expect(page.nextCursor).toBeNull();
    });

    it('returns an empty page for an empty table', async () => {
      await expect(
        cursorPaginate({}, { sortField: 'createdAt' }, fakeFindMany([])),
      ).resolves.toEqual({ items: [], nextCursor: null });
    });

    it('rejects an invalid cursor before querying', async () => {
      const fetch = fakeFindMany(rows);

      await expect(
        cursorPaginate({ cursor: 'garbage' }, { sortField: 'createdAt' }, fetch),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('isCursorRequest', () => {
    it('opts into cursor mode whenever cursor is sent, even empty', () => {
      expect(isCursorRequest({ cursor: '' })).toBe(true);
      expect(isCursorRequest({ cursor: 'abc' })).toBe(true);
      expect(isCursorRequest({})).toBe(false);
    });
  });

  describe('CursorPaginationQueryDto', () => {
    it('defaults limit to 20 and accepts a cursor', async () => {
      const dto = plainToInstance(CursorPaginationQueryDto, { cursor: encodeCursor(at(1), 'r1') });

      expect(await validate(dto)).toHaveLength(0);
      expect(dto.limit).toBe(20);
    });

    it('rejects a limit above the maximum', async () => {
      const dto = plainToInstance(CursorPaginationQueryDto, { limit: MAX_CURSOR_PAGE_LIMIT + 1 });

      expect((await validate(dto))[0].constraints?.max).toBeDefined();
    });

    it('rejects an oversized cursor', async () => {
      const dto = plainToInstance(CursorPaginationQueryDto, { cursor: 'a'.repeat(513) });

      expect((await validate(dto))[0].constraints?.maxLength).toBeDefined();
    });
  });
});
