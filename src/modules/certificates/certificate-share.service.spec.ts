import {
  ForbiddenException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CertificateShareService } from './certificate-share.service';

const mockPrisma = {
  certificate: { findUnique: jest.fn() },
  certificateShare: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
};

const configValues: Record<string, string> = {
  PUBLIC_API_URL: 'https://api.hamplard.test/api/v1',
  FRONTEND_URL: 'https://hamplard.test',
  PLATFORM_NAME: 'Hamplard',
};

const mockConfig = {
  get: jest.fn((key: string, fallback?: string) => configValues[key] ?? fallback),
};

const certificate = {
  id: 'CERT-ABC123',
  studentId: 'student-1',
  courseId: 'course-1',
  courseTitle: 'Professional Tailoring',
  instructorAddress: 'GINSTRUCTOR',
  txHash: null,
  isRevoked: false,
  issuedAt: new Date('2026-08-15T10:00:00.000Z'),
  student: { name: 'Jane Doe' },
  course: { thumbnailUrl: 'https://cdn.hamplard.test/tailoring.png' },
};

describe('CertificateShareService', () => {
  let service: CertificateShareService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CertificateShareService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ConfigService, useValue: mockConfig },
      ],
    }).compile();

    service = module.get(CertificateShareService);
    jest.clearAllMocks();
  });

  // ─── generateShareLink ────────────────────────────────────────────────────

  describe('generateShareLink()', () => {
    it('creates an idempotent share link and LinkedIn add-to-profile URL', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);
      // No existing share record
      mockPrisma.certificateShare.findUnique.mockResolvedValue(null);
      mockPrisma.certificateShare.upsert.mockResolvedValue({
        id: 'share-1',
        certificateId: certificate.id,
        token: 'public-token',
        viewCount: 4,
        isDisabled: false,
      });

      const result = await service.generateShareLink(certificate.id, 'student-1');

      expect(mockPrisma.certificateShare.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { certificateId: certificate.id } }),
      );
      expect(result.shareUrl).toBe(
        'https://api.hamplard.test/api/v1/certificates/share/public-token',
      );
      expect(result.linkedinUrl).toContain('startTask=CERTIFICATION_NAME');
      expect(result.linkedinUrl).toContain('certId=CERT-ABC123');
      expect(result.linkedinMetadata).toEqual(
        expect.objectContaining({
          certificationName: 'Professional Tailoring',
          credentialId: 'CERT-ABC123',
          issueYear: 2026,
          issueMonth: 8,
        }),
      );
      expect(result.openGraph.image).toBe(certificate.course.thumbnailUrl);
      expect(result.viewCount).toBe(4);
    });

    it('rejects a missing certificate', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(null);

      await expect(
        service.generateShareLink('missing', 'student-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it("rejects sharing another student's certificate", async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);

      await expect(
        service.generateShareLink(certificate.id, 'student-2'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a revoked certificate', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue({
        ...certificate,
        isRevoked: true,
      });

      await expect(
        service.generateShareLink(certificate.id, 'student-1'),
      ).rejects.toThrow(GoneException);
      expect(mockPrisma.certificateShare.upsert).not.toHaveBeenCalled();
    });

    // ── Re-share after revocation (issue #480) ─────────────────────────────

    it('issues a fresh token when the previous share link was revoked (never reactivates old token)', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);
      const oldShare = {
        id: 'share-old',
        certificateId: certificate.id,
        token: 'old-token',
        viewCount: 10,
        isDisabled: true,
        revokedAt: new Date(),
      };
      mockPrisma.certificateShare.findUnique.mockResolvedValue(oldShare);
      mockPrisma.certificateShare.delete.mockResolvedValue(oldShare);
      const freshShare = {
        id: 'share-new',
        certificateId: certificate.id,
        token: 'fresh-token',
        viewCount: 0,
        isDisabled: false,
      };
      mockPrisma.certificateShare.create.mockResolvedValue(freshShare);

      const result = await service.generateShareLink(certificate.id, 'student-1');

      // Old disabled record must be deleted, not updated
      expect(mockPrisma.certificateShare.delete).toHaveBeenCalledWith({
        where: { id: 'share-old' },
      });
      // A brand-new record must be created
      expect(mockPrisma.certificateShare.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ certificateId: certificate.id }),
        }),
      );
      // The old token must NOT appear in the response
      expect(result.shareUrl).not.toContain('old-token');
      expect(result.shareUrl).toContain('fresh-token');
      // upsert must NOT have been called (no reactivation path)
      expect(mockPrisma.certificateShare.upsert).not.toHaveBeenCalled();
    });
  });

  // ─── revokeShareLink ──────────────────────────────────────────────────────

  describe('revokeShareLink()', () => {
    it('marks the active share as disabled and sets revokedAt', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);
      const activeShare = {
        id: 'share-1',
        certificateId: certificate.id,
        token: 'public-token',
        isDisabled: false,
        viewCount: 5,
      };
      mockPrisma.certificateShare.findUnique.mockResolvedValue(activeShare);
      mockPrisma.certificateShare.update.mockResolvedValue({
        ...activeShare,
        isDisabled: true,
        revokedAt: new Date(),
      });

      const result = await service.revokeShareLink(certificate.id, 'student-1');

      expect(mockPrisma.certificateShare.update).toHaveBeenCalledWith({
        where: { id: 'share-1' },
        data: { isDisabled: true, revokedAt: expect.any(Date) },
      });
      expect(result).toEqual({ revoked: true, certificateId: certificate.id });
    });

    it('rejects revocation for a certificate that does not exist', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(null);

      await expect(
        service.revokeShareLink('missing', 'student-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it("rejects revoking another student's share link", async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);

      await expect(
        service.revokeShareLink(certificate.id, 'student-2'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('returns 404 when there is no active share link to revoke', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);
      // No share record at all
      mockPrisma.certificateShare.findUnique.mockResolvedValue(null);

      await expect(
        service.revokeShareLink(certificate.id, 'student-1'),
      ).rejects.toThrow(NotFoundException);
      expect(mockPrisma.certificateShare.update).not.toHaveBeenCalled();
    });

    it('returns 404 when the share link is already disabled', async () => {
      mockPrisma.certificate.findUnique.mockResolvedValue(certificate);
      mockPrisma.certificateShare.findUnique.mockResolvedValue({
        id: 'share-1',
        isDisabled: true,
        revokedAt: new Date(),
      });

      await expect(
        service.revokeShareLink(certificate.id, 'student-1'),
      ).rejects.toThrow(NotFoundException);
      expect(mockPrisma.certificateShare.update).not.toHaveBeenCalled();
    });
  });

  // ─── getShareMetadata (revoked token = 404) ───────────────────────────────

  describe('getShareMetadata()', () => {
    it('returns 404 for a revoked (disabled) share token', async () => {
      mockPrisma.certificateShare.findUnique.mockResolvedValue({
        id: 'share-1',
        token: 'revoked-token',
        isDisabled: true,
        viewCount: 3,
        certificate,
      });

      await expect(
        service.getShareMetadata('revoked-token'),
      ).rejects.toThrow(NotFoundException);
    });

    it('returns 404 for an unknown token', async () => {
      mockPrisma.certificateShare.findUnique.mockResolvedValue(null);

      await expect(
        service.getShareMetadata('unknown-token'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── renderSharePage ──────────────────────────────────────────────────────

  describe('renderSharePage()', () => {
    it('increments the counter and renders Open Graph metadata', async () => {
      mockPrisma.certificateShare.findUnique.mockResolvedValue({
        id: 'share-1',
        token: 'public-token',
        viewCount: 4,
        isDisabled: false,
        certificate,
      });
      mockPrisma.certificateShare.update.mockResolvedValue({
        id: 'share-1',
        token: 'public-token',
        viewCount: 5,
      });

      const result = await service.renderSharePage('public-token');

      expect(mockPrisma.certificateShare.update).toHaveBeenCalledWith({
        where: { id: 'share-1' },
        data: {
          viewCount: { increment: 1 },
          lastViewedAt: expect.any(Date),
        },
      });
      expect(result.viewCount).toBe(5);
      expect(result.html).toContain('<meta property="og:title"');
      expect(result.html).toContain('<meta property="og:image"');
      expect(result.html).toContain('Verify this certificate');
    });

    it('returns 404 for a revoked share token (no view increment)', async () => {
      mockPrisma.certificateShare.findUnique.mockResolvedValue({
        id: 'share-1',
        token: 'revoked-token',
        viewCount: 4,
        isDisabled: true,
        certificate,
      });

      await expect(service.renderSharePage('revoked-token')).rejects.toThrow(
        NotFoundException,
      );
      expect(mockPrisma.certificateShare.update).not.toHaveBeenCalled();
    });

    it('does not count a view after the certificate itself is revoked', async () => {
      mockPrisma.certificateShare.findUnique.mockResolvedValue({
        id: 'share-1',
        token: 'public-token',
        viewCount: 4,
        isDisabled: false,
        certificate: { ...certificate, isRevoked: true },
      });

      await expect(service.renderSharePage('public-token')).rejects.toThrow(
        GoneException,
      );
      expect(mockPrisma.certificateShare.update).not.toHaveBeenCalled();
    });
  });
});
