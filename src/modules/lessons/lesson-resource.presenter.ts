import { CdnService } from '../uploads/cdn.service';

export interface LessonResourceRow {
  id: string;
  lessonId: string;
  title: string;
  url: string;
  fileName: string | null;
  size: number | null;
  type: string | null;
  createdAt: Date;
}

/**
 * Public shape of a lesson resource (issue #499). The stored reference is never
 * exposed: callers get a short-lived signed download URL, issued only after the
 * lesson access check has passed.
 */
export function presentLessonResource(row: LessonResourceRow, cdn: CdnService) {
  const signed = cdn.signLessonMediaUrl(row.url);
  return {
    id: row.id,
    lessonId: row.lessonId,
    title: row.title,
    fileName: row.fileName,
    size: row.size,
    type: row.type,
    createdAt: row.createdAt,
    downloadUrl: signed?.url ?? null,
    downloadUrlExpiresAt: signed?.expiresAt ?? null,
  };
}
