-- `VENUE_REQUEST` was added to the Prisma enum without a migration, so
-- databases built by `migrate deploy` rejected every venue request and
-- ownership notification.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VENUE_REQUEST';
