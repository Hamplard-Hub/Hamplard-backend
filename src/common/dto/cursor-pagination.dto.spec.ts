import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CursorPaginationQueryDto,
  buildCursorQuery,
  decodeCursor,
  encodeCursor,
  normalizeCursorLimit,
  paginateByCursor,
  toCursorPage,
  withCursorWhere,
} from './cursor-pagination.dto';

const row = (id: string, iso: string) => ({ id, createdAt: new Date(iso) });

describe('cursor pagination helper (Issue #593)', () => {
  describe('CursorPaginationQueryDto', () => {
    it('defaults limit to 20 and has no cursor', () => {
      const dto = new CursorPaginationQueryDto();
      expect(dto.limit).toBe(20);
      expect(dto.cursor).toBeUndefined();
    });

    it('accepts a cursor and a numeric-string limit', async () => {
      const dto = plainToInstance(CursorPaginationQueryDto, { cursor: 'abc', limit: '50' });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.limit).toBe(50);
    });

    it('rejects limits outside 1..100', async () => {
      for (const limit of [0, 101, 1.5]) {
        const dto = plainToInstance(CursorPaginationQueryDto, { limit });
        expect((await validate(dto)).length).toBeGreaterThan(0);
      }
    });
  });

  describe('encodeCursor / decodeCursor', () => {
    it('round-trips a date and id', () => {
      const date = new Date('2026-01-02T03:04:05.678Z');
      const cursor = encodeCursor(date, 'id-1');
      expect(cursor).not.toContain('id-1'); // opaque
      expect(decodeCursor(cursor)).toEqual({ v: date.toISOString(), id: 'id-1' });
    });

    it.each(['not-a-cursor', '', Buffer.from('{"v":"nope","id":"x"}').toString('base64url')])(
      'rejects malformed cursor %p with 400',
      (cursor) => {
        expect(() => decodeCursor(cursor)).toThrow(BadRequestException);
      },
    );
  });

  describe('normalizeCursorLimit', () => {
    it('clamps to [1, max] and falls back to the default', () => {
      expect(normalizeCursorLimit(undefined)).toBe(20);
      expect(normalizeCursorLimit(0)).toBe(1);
      expect(normalizeCursorLimit(500)).toBe(100);
      expect(normalizeCursorLimit(500, 200)).toBe(200);
      expect(normalizeCursorLimit(undefined, 200, 50)).toBe(50);
    });
  });

  describe('buildCursorQuery', () => {
    it('has no keyset condition on the first page and fetches one extra row', () => {
      expect(buildCursorQuery('createdAt', undefined, 10)).toEqual({
        where: undefined,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 11,
      });
    });

    it('resumes strictly after the cursor row using (sortField, id)', () => {
      const date = new Date('2026-01-01T00:00:00.000Z');
      const { where } = buildCursorQuery('createdAt', encodeCursor(date, 'id-5'), 10);
      expect(where).toEqual({
        OR: [{ createdAt: { lt: date } }, { createdAt: date, id: { lt: 'id-5' } }],
      });
    });
  });

  describe('toCursorPage', () => {
    it('returns a null nextCursor on the last page', () => {
      const rows = [row('b', '2026-01-02T00:00:00Z'), row('a', '2026-01-01T00:00:00Z')];
      expect(toCursorPage(rows, 2, 'createdAt')).toEqual({ items: rows, nextCursor: null });
    });

    it('drops the look-ahead row and points nextCursor at the last item', () => {
      const rows = [
        row('c', '2026-01-03T00:00:00Z'),
        row('b', '2026-01-02T00:00:00Z'),
        row('a', '2026-01-01T00:00:00Z'),
      ];
      const page = toCursorPage(rows, 2, 'createdAt');
      expect(page.items.map((r) => r.id)).toEqual(['c', 'b']);
      expect(decodeCursor(page.nextCursor!)).toEqual({
        v: '2026-01-02T00:00:00.000Z',
        id: 'b',
      });
    });
  });

  describe('withCursorWhere', () => {
    it('leaves filters untouched without a cursor and ANDs them otherwise', () => {
      const where = { userId: 'u1' };
      expect(withCursorWhere(where, undefined)).toBe(where);
      expect(withCursorWhere(where, { OR: [] })).toEqual({ AND: [where, { OR: [] }] });
    });
  });

  describe('paginateByCursor', () => {
    // In-memory stand-in for a findMany over (createdAt desc, id desc).
    const data = Array.from({ length: 5 }, (_, i) =>
      row(`id-${i}`, `2026-01-0${(i % 3) + 1}T00:00:00Z`),
    ).sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
    const fetch = jest.fn(async ({ where, take }) => {
      const filtered = where
        ? data.filter(
            (r) =>
              r.createdAt < where.OR[0].createdAt.lt ||
              (r.createdAt.getTime() === where.OR[1].createdAt.getTime() &&
                r.id < where.OR[1].id.lt),
          )
        : data;
      return filtered.slice(0, take);
    });

    it('walks every row exactly once across pages, including ties on createdAt', async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await paginateByCursor({ cursor, limit: 2, sortField: 'createdAt' }, fetch);
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 10);

      expect(pages).toBe(3);
      expect(seen).toEqual(data.map((r) => r.id));
    });
  });
});
