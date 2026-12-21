import { StellarService } from '../../common/stellar/stellar.service';
import { CoursesService } from './courses.service';

/**
 * Issue #637 — course capacity DTOs.
 *
 * The contract (`get_course`) is the source of truth: `max_capacity: None`
 * means unlimited (null capacity + null seatsRemaining), `capacity_mode`
 * decides which counter is capped (Lifetime → total_enrollments,
 * Concurrent → active_enrollments). Reads are cached; failures return nulls
 * WITHOUT writing to the cache so a stale-but-valid value survives an RPC
 * outage.
 */
describe('StellarService.getCourseCapacityOnChain (issue #637)', () => {
  let stellar: StellarService;

  const build = (result: any) => {
    const service = new StellarService({ get: jest.fn() } as any);
    jest.spyOn(service as any, 'simulateCall').mockResolvedValue(result);
    return service;
  };

  it('derives capacity, mode and remaining seats for a Lifetime course', async () => {
    stellar = build({
      max_capacity: 100,
      capacity_mode: ['Lifetime'],
      total_enrollments: 40,
      active_enrollments: 12,
    });

    await expect(stellar.getCourseCapacityOnChain('COURSE-1')).resolves.toEqual({
      capacity: 100,
      capacityMode: 'Lifetime',
      seatsRemaining: 60, // 100 - total_enrollments
      totalEnrollments: 40,
      activeEnrollments: 12,
    });
  });

  it('caps Concurrent courses by active enrollments instead', async () => {
    stellar = build({
      max_capacity: 50,
      capacity_mode: ['Concurrent'],
      total_enrollments: 40,
      active_enrollments: 48,
    });

    const result = await stellar.getCourseCapacityOnChain('COURSE-1');
    expect(result?.capacityMode).toBe('Concurrent');
    expect(result?.seatsRemaining).toBe(2); // 50 - active_enrollments
  });

  it('returns null capacity for an unlimited (None) course', async () => {
    stellar = build({
      max_capacity: null,
      capacity_mode: ['Lifetime'],
      total_enrollments: 999,
      active_enrollments: 5,
    });

    const result = await stellar.getCourseCapacityOnChain('COURSE-1');
    expect(result).toMatchObject({
      capacity: null,
      capacityMode: 'Lifetime',
      seatsRemaining: null,
      totalEnrollments: 999,
    });
  });

  it('clamps seatsRemaining at 0 when counters are stale', async () => {
    stellar = build({
      max_capacity: 10,
      capacity_mode: ['Lifetime'],
      total_enrollments: 12,
      active_enrollments: 12,
    });

    const result = await stellar.getCourseCapacityOnChain('COURSE-1');
    expect(result?.seatsRemaining).toBe(0);
  });

  it('returns null when the course is not registered on-chain', async () => {
    stellar = build(null);
    await expect(stellar.getCourseCapacityOnChain('COURSE-X')).resolves.toBeNull();
  });

  it('propagates simulation failures so callers can avoid caching them', async () => {
    stellar = build(null);
    (stellar as any).simulateCall.mockRejectedValue(new Error('rpc down'));
    await expect(stellar.getCourseCapacityOnChain('COURSE-1')).rejects.toThrow(/rpc down/);
  });
});

describe('CoursesService capacity cache (issue #637)', () => {
  let service: CoursesService;

  const mockCache = {
    buildKey: jest.fn((ns: string, params: any) => `cache:${ns}:${params.courseId}`),
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    invalidateNamespace: jest.fn(),
  };
  const mockStellar = { getCourseCapacityOnChain: jest.fn() };

  const onChain = {
    capacity: 30,
    capacityMode: 'Concurrent' as const,
    seatsRemaining: 7,
    totalEnrollments: 50,
    activeEnrollments: 23,
  };

  const build = () =>
    new CoursesService(
      {} as any, // prisma
      {} as any, // notifications
      {} as any, // feeCalculator
      {} as any, // search
      mockCache as any,
      {} as any, // config
      {} as any, // cdn
      mockStellar as any,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.get.mockResolvedValue(null);
    mockCache.set.mockResolvedValue(undefined);
    mockCache.del.mockResolvedValue(undefined);
    mockStellar.getCourseCapacityOnChain.mockResolvedValue(onChain);
    service = build();
  });

  it('returns the cached value without hitting the contract', async () => {
    mockCache.get.mockResolvedValue({
      capacity: 30,
      capacityMode: 'Concurrent',
      seatsRemaining: 7,
    });

    const result = await service.getCourseCapacity('COURSE-1');

    expect(result).toEqual({ capacity: 30, capacityMode: 'Concurrent', seatsRemaining: 7 });
    expect(mockStellar.getCourseCapacityOnChain).not.toHaveBeenCalled();
  });

  it('reads through from the contract and caches for 300s', async () => {
    const result = await service.getCourseCapacity('COURSE-1');

    expect(result).toEqual({
      capacity: 30,
      capacityMode: 'Concurrent',
      seatsRemaining: 7,
    });
    expect(mockStellar.getCourseCapacityOnChain).toHaveBeenCalledWith('COURSE-1');
    expect(mockCache.set).toHaveBeenCalledWith(
      'cache:courses:capacity:COURSE-1',
      { capacity: 30, capacityMode: 'Concurrent', seatsRemaining: 7 },
      300,
    );
  });

  it('does NOT cache when the course is not registered on-chain', async () => {
    mockStellar.getCourseCapacityOnChain.mockResolvedValue(null);

    await expect(service.getCourseCapacity('COURSE-1')).resolves.toBeNull();
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('returns nulls on an RPC failure without overwriting a cached value', async () => {
    mockStellar.getCourseCapacityOnChain.mockRejectedValue(new Error('rpc down'));

    await expect(service.getCourseCapacity('COURSE-1')).resolves.toBeNull();
    expect(mockCache.set).not.toHaveBeenCalled();
    expect(mockCache.del).not.toHaveBeenCalled();
  });

  it('caches the unlimited configuration as nulls (still a valid read)', async () => {
    mockStellar.getCourseCapacityOnChain.mockResolvedValue({
      capacity: null,
      capacityMode: 'Lifetime',
      seatsRemaining: null,
      totalEnrollments: 10,
      activeEnrollments: 3,
    });

    const result = await service.getCourseCapacity('COURSE-1');
    expect(result).toEqual({ capacity: null, capacityMode: 'Lifetime', seatsRemaining: null });
    expect(mockCache.set).toHaveBeenCalledTimes(1);
  });

  it('invalidateCourseCapacity deletes only that course key', async () => {
    await service.invalidateCourseCapacity('COURSE-9');
    expect(mockCache.del).toHaveBeenCalledWith('cache:courses:capacity:COURSE-9');
  });

  it('attachCourseCapacity spreads the three DTO fields onto a course', async () => {
    const attached = await service.attachCourseCapacity({
      id: 'COURSE-1',
      title: 'Tailoring 101',
    });

    expect(attached).toEqual({
      id: 'COURSE-1',
      title: 'Tailoring 101',
      capacity: 30,
      capacityMode: 'Concurrent',
      seatsRemaining: 7,
    });
  });

  it('attachCourseCapacity yields nulls when the read fails', async () => {
    mockStellar.getCourseCapacityOnChain.mockRejectedValue(new Error('rpc down'));

    const attached = await service.attachCourseCapacity({ id: 'COURSE-1' });

    expect(attached).toEqual({
      id: 'COURSE-1',
      capacity: null,
      capacityMode: null,
      seatsRemaining: null,
    });
  });
});
