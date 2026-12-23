-- Issue #582, #583, #581: Add missing indexes on foreign keys
-- These indexes improve query performance and speed up cascade deletes.

-- Issue #582: Coupon and referral foreign keys
CREATE INDEX "enrollments_couponId_idx" ON "enrollments"("couponId");
CREATE INDEX "enrollments_referralRewardId_idx" ON "enrollments"("referralRewardId");
CREATE INDEX "checkout_quotes_couponId_idx" ON "checkout_quotes"("couponId");
CREATE INDEX "checkout_quotes_referralRewardId_idx" ON "checkout_quotes"("referralRewardId");
CREATE INDEX "coupons_courseId_idx" ON "coupons"("courseId");
CREATE INDEX "coupons_createdById_idx" ON "coupons"("createdById");
CREATE INDEX "referrals_referralCodeId_idx" ON "referrals"("referralCodeId");
CREATE INDEX "referral_rewards_enrollmentId_idx" ON "referral_rewards"("enrollmentId");

-- Issue #583: Reviewer/resolver and cascade-related foreign keys
CREATE INDEX "disputes_resolvedById_idx" ON "disputes"("resolvedById");
CREATE INDEX "disputes_referenceId_idx" ON "disputes"("referenceId");
CREATE INDEX "kyc_submissions_reviewedById_idx" ON "kyc_submissions"("reviewedById");
CREATE INDEX "moderation_flags_resolvedById_idx" ON "moderation_flags"("resolvedById");
CREATE INDEX "enrollment_fraud_flags_reviewedById_idx" ON "enrollment_fraud_flags"("reviewedById");
CREATE INDEX "enrollment_fraud_flags_blockedCourseId_idx" ON "enrollment_fraud_flags"("blockedCourseId");
CREATE INDEX "payouts_scheduleId_idx" ON "payouts"("scheduleId");

-- Issue #581: Hot foreign keys on course curriculum queries
CREATE INDEX "lessons_moduleId_idx" ON "lessons"("moduleId");
CREATE INDEX "course_modules_courseId_idx" ON "course_modules"("courseId");
