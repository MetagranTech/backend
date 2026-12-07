const assert = require('assert');
const path = require('path');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const reportingService = require('../src/services/reportingService');
const Booking = require('../src/models/Booking');

let passed = 0;
let failed = 0;

function check(condition, msg) {
  if (condition) {
    console.log(`  ✓ ${msg}`);
    passed++;
  } else {
    console.error(`  ✗ ${msg}`);
    failed++;
  }
}

(async () => {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  console.log('Connected to in-memory MongoDB for Booking Count Reconciliation Tests\n');

  try {
    // 1. Empty collection
    console.log('1. Empty booking collection');
    const emptyRange = reportingService.getPeriodDateRange('1week');
    const emptySummary = await reportingService.getPeriodSummary(emptyRange.startDate, emptyRange.endDate);
    check(emptySummary.totalBookings === 0, 'totalBookings === 0');
    check(
      emptySummary.pendingBookings +
        emptySummary.assignedTransitBookings +
        emptySummary.inProgressBookings +
        emptySummary.completedBookings +
        emptySummary.cancelledBookings +
        emptySummary.failedBookings +
        emptySummary.unknownBookings ===
        0,
      'Sum of all mutually exclusive buckets === 0'
    );

    // 2. All known statuses + CONFIRMED + Travelling + Arrived + Failed + Unknown
    console.log('\n2. Known statuses, CONFIRMED, Assigned/Transit, Failed, and Unknown');
    const now = new Date();
    const baseFields = { category: 'General', address: '123 Test St, Trichy', latitude: 10.7905, longitude: 78.7047 };
    const docs = [
      // Pending / New (3)
      { ...baseFields, customId: 'BK-R1', customerName: 'C1', service: 'Plumbing', status: 'PENDING', price: '₹499', priceNum: 499, createdAt: now },
      { ...baseFields, customId: 'BK-R2', customerName: 'C2', service: 'Plumbing', status: 'CONFIRMED', price: '₹499', priceNum: 499, createdAt: now },
      { ...baseFields, customId: 'BK-R3', customerName: 'C3', service: 'Plumbing', status: 'Created', price: '₹499', priceNum: 499, createdAt: now },
      // Assigned / Transit (4: Accepted + Travelling + Arrived)
      { ...baseFields, customId: 'BK-R4', customerName: 'C4', service: 'AC', status: 'WORKER_ACCEPTED', price: '₹599', priceNum: 599, createdAt: now },
      { ...baseFields, customId: 'BK-R5', customerName: 'C5', service: 'AC', status: 'TRAVELLING', price: '₹599', priceNum: 599, createdAt: now },
      { ...baseFields, customId: 'BK-R6', customerName: 'C6', service: 'AC', status: 'Worker on the way', price: '₹599', priceNum: 599, createdAt: now },
      { ...baseFields, customId: 'BK-R7', customerName: 'C7', service: 'AC', status: 'ARRIVED', price: '₹599', priceNum: 599, createdAt: now },
      // In Progress (2)
      { ...baseFields, customId: 'BK-R8', customerName: 'C8', service: 'Cleaning', status: 'WORK_STARTED', price: '₹899', priceNum: 899, createdAt: now },
      { ...baseFields, customId: 'BK-R9', customerName: 'C9', service: 'Cleaning', status: 'Work started', price: '₹899', priceNum: 899, createdAt: now },
      // Completed (3) - one has paymentStatus FAILED to verify payment failure doesn't double-count failedBookings
      { ...baseFields, customId: 'BK-R10', customerName: 'C10', service: 'Painting', status: 'COMPLETED', paymentStatus: 'PAID', price: '₹1200', priceNum: 1200, createdAt: now },
      { ...baseFields, customId: 'BK-R11', customerName: 'C11', service: 'Painting', status: 'WORK_FINISHED', paymentStatus: 'PAID', price: '₹1200', priceNum: 1200, createdAt: now },
      { ...baseFields, customId: 'BK-R12', customerName: 'C12', service: 'Painting', status: 'CUSTOMER_CONFIRMED', paymentStatus: 'FAILED', price: '₹1200', priceNum: 1200, createdAt: now },
      // Cancelled (2)
      { ...baseFields, customId: 'BK-R13', customerName: 'C13', service: 'Electrical', status: 'CANCELLED', price: '₹299', priceNum: 299, createdAt: now },
      { ...baseFields, customId: 'BK-R14', customerName: 'C14', service: 'Electrical', status: 'DECLINED', price: '₹299', priceNum: 299, createdAt: now },
      // Failed (2)
      { ...baseFields, customId: 'BK-R15', customerName: 'C15', service: 'Carpentry', status: 'EXPIRED', price: '₹399', priceNum: 399, createdAt: now },
      { ...baseFields, customId: 'BK-R16', customerName: 'C16', service: 'Carpentry', status: 'FAILED', price: '₹399', priceNum: 399, createdAt: now },
      // Unknown (1)
      { ...baseFields, customId: 'BK-R17', customerName: 'C17', service: 'General', status: 'MYSTERY_LEGACY_STATE', price: '₹199', priceNum: 199, createdAt: now },
    ];
    await Booking.collection.insertMany(docs);

    const summary = await reportingService.getPeriodSummary(emptyRange.startDate, emptyRange.endDate);
    check(summary.totalBookings === 17, `totalBookings === 17 (got ${summary.totalBookings})`);
    check(summary.pendingBookings === 3, `pendingBookings === 3 (got ${summary.pendingBookings})`);
    check(summary.assignedTransitBookings === 4, `assignedTransitBookings === 4 (got ${summary.assignedTransitBookings})`);
    check(summary.inProgressBookings === 2, `inProgressBookings === 2 (got ${summary.inProgressBookings})`);
    check(summary.completedBookings === 3, `completedBookings === 3 (got ${summary.completedBookings})`);
    check(summary.cancelledBookings === 2, `cancelledBookings === 2 (got ${summary.cancelledBookings})`);
    check(summary.failedBookings === 2, `failedBookings === 2 (got ${summary.failedBookings})`);
    check(summary.unknownBookings === 1, `unknownBookings === 1 (got ${summary.unknownBookings})`);
    check(
      summary.unknownStatuses.includes('MYSTERY_LEGACY_STATE'),
      'unknownStatuses reports MYSTERY_LEGACY_STATE'
    );

    const sumBuckets =
      summary.pendingBookings +
      summary.assignedTransitBookings +
      summary.inProgressBookings +
      summary.completedBookings +
      summary.cancelledBookings +
      summary.failedBookings +
      summary.unknownBookings;
    check(sumBuckets === summary.totalBookings, `Reconciliation invariant: ${sumBuckets} === ${summary.totalBookings}`);

    // 3. Filter matching vs summary counts
    console.log('\n3. Filter matching parity with card counts');
    const allSaved = await Booking.find({}).lean();
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Created')).length === summary.pendingBookings,
      'Pending filter matches pendingBookings'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Accepted')).length === summary.assignedTransitBookings,
      'Accepted / Assigned / Transit filter matches assignedTransitBookings (excludes InProgress)'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'InProgress')).length === summary.inProgressBookings,
      'InProgress filter matches inProgressBookings'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Completed')).length === summary.completedBookings,
      'Completed filter matches completedBookings'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Cancelled')).length === summary.cancelledBookings,
      'Cancelled filter matches cancelledBookings'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Failed')).length === summary.failedBookings,
      'Failed filter matches failedBookings'
    );
    check(
      allSaved.filter(b => reportingService.matchesBookingStatusFilter(b.status, 'Unknown')).length === summary.unknownBookings,
      'Unknown filter matches unknownBookings'
    );

    // 4. Duplicate booking IDs deduplication
    console.log('\n4. Duplicate booking IDs');
    const deduped = reportingService.deduplicateBookings([
      { _id: 'abc', status: 'CONFIRMED' },
      { _id: 'abc', status: 'CONFIRMED' },
      { _id: 'def', status: 'COMPLETED' },
    ]);
    check(deduped.length === 2, `deduplicateBookings collapses duplicates (got ${deduped.length})`);

    // 5. Date range boundary inclusivity
    console.log('\n5. Date-range boundaries');
    const oldDate = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000);
    await Booking.create({ ...baseFields, customId: 'BK-OLD', customerName: 'Old', service: 'Plumbing', status: 'COMPLETED', price: '₹500', priceNum: 500, createdAt: oldDate });
    const weekSummary = await reportingService.getPeriodSummary(emptyRange.startDate, emptyRange.endDate);
    check(weekSummary.totalBookings === 17, 'Out-of-range booking excluded from 1week summary');
    const allTimeRange = reportingService.getPeriodDateRange('all');
    const allTimeSummary = await reportingService.getPeriodSummary(allTimeRange.startDate, allTimeRange.endDate);
    check(allTimeSummary.totalBookings === 18, 'Out-of-range booking included in all-time summary');

    // 6. Custom range boundary inclusivity (00:00:00.000 to 23:59:59.999)
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const customRange = reportingService.getPeriodDateRange('custom', todayIso, todayIso);
    const customSummary = await reportingService.getPeriodSummary(customRange.startDate, customRange.endDate);
    check(customSummary.totalBookings === 17, `Custom range for today includes all 17 bookings (got ${customSummary.totalBookings})`);
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
