import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AuditLogService } from './audit-log.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DistributedLockService } from '../../common/scheduling/distributed-lock.service';
import { AuditAction, AuditTargetType } from '@prisma/client';

describe('AuditLogService', () => {
  let service: AuditLogService;
  let prisma: PrismaService;
  let config: ConfigService;

  const mockPrisma = {
    adminAuditLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      deleteMany: jest.fn(),
    },
  };

  const mockConfig = {
    get: jest.fn().mockImplementation((key, defaultValue) => defaultValue),
  };
  const mockLockService = {
    withLock: jest.fn((_name, _ttl, callback) => callback()),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditLogService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ConfigService, useValue: mockConfig },
        { provide: DistributedLockService, useValue: mockLockService },
      ],
    }).compile();

    service = module.get<AuditLogService>(AuditLogService);
    prisma = module.get<PrismaService>(PrismaService);
    config = module.get<ConfigService>(ConfigService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createEntry', () => {
    it('should create an audit log entry', async () => {
      const dto = {
        action: AuditAction.COURSE_APPROVED,
        targetType: AuditTargetType.COURSE,
        targetId: 'course-123',
        ipAddress: '127.0.0.1',
      };
      
      const expectedCreate = {
        actorId: 'admin-1',
        action: dto.action,
        targetType: dto.targetType,
        targetId: dto.targetId,
        metadata: null,
        ipAddress: dto.ipAddress,
      };

      mockPrisma.adminAuditLog.create.mockResolvedValue(expectedCreate);

      const result = await service.createEntry('admin-1', dto);

      expect(prisma.adminAuditLog.create).toHaveBeenCalledWith({ data: expectedCreate });
      expect(result).toEqual(expectedCreate);
    });
  });

  describe('findAll', () => {
    it('should return a cursor page', async () => {
      const mockData = [{ id: 'log-1', createdAt: new Date() }];
      mockPrisma.adminAuditLog.findMany.mockResolvedValue(mockData);

      const query = { limit: 10 };
      const result = await service.findAll(query);

      expect(prisma.adminAuditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 11,
      }));
      expect(result.items).toEqual(mockData);
      expect(result.nextCursor).toBeNull();
    });
  });

  describe('purgeOldEntries', () => {
    it('should delete entries older than retention days', async () => {
      mockPrisma.adminAuditLog.deleteMany.mockResolvedValue({ count: 5 });
      
      await service.purgeOldEntries();

      expect(prisma.adminAuditLog.deleteMany).toHaveBeenCalled();
    });
  });
});
