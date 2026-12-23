-- Issue #468: explicit onDelete rules for relations whose constraint names and
-- current rules are confirmed by the existing migration history.
-- Constraints whose name or current rule is not in the repository history are
-- NOT changed here (see the pull request body).

-- DropForeignKey
ALTER TABLE "notification_device_tokens" DROP CONSTRAINT "notification_device_tokens_userId_fkey";

-- AddForeignKey
ALTER TABLE "notification_device_tokens" ADD CONSTRAINT "notification_device_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "notification_preferences" DROP CONSTRAINT "notification_preferences_userId_fkey";

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "notification_digest_preferences" DROP CONSTRAINT "notification_digest_preferences_userId_fkey";

-- AddForeignKey
ALTER TABLE "notification_digest_preferences" ADD CONSTRAINT "notification_digest_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "wishlist_items" DROP CONSTRAINT "wishlist_items_studentId_fkey";

-- AddForeignKey
ALTER TABLE "wishlist_items" ADD CONSTRAINT "wishlist_items_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "wishlist_items" DROP CONSTRAINT "wishlist_items_courseId_fkey";

-- AddForeignKey
ALTER TABLE "wishlist_items" ADD CONSTRAINT "wishlist_items_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "learning_path_enrollments" DROP CONSTRAINT "learning_path_enrollments_studentId_fkey";

-- AddForeignKey
ALTER TABLE "learning_path_enrollments" ADD CONSTRAINT "learning_path_enrollments_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "enrollments" DROP CONSTRAINT "enrollments_courseId_fkey";

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "bundle_enrollments" DROP CONSTRAINT "bundle_enrollments_bundleId_fkey";

-- AddForeignKey
ALTER TABLE "bundle_enrollments" ADD CONSTRAINT "bundle_enrollments_bundleId_fkey" FOREIGN KEY ("bundleId") REFERENCES "bundles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "bundle_enrollments" DROP CONSTRAINT "bundle_enrollments_studentId_fkey";

-- AddForeignKey
ALTER TABLE "bundle_enrollments" ADD CONSTRAINT "bundle_enrollments_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "refunds" DROP CONSTRAINT "refunds_enrollmentId_fkey";

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_enrollmentId_fkey";

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
