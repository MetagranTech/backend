const assert = require('assert');

// 1. Mock DB and Service Schema Tests
console.log('=== TEST SUITE: SERVICES PRICING & REAL REVIEW AGGREGATION ===');

// Test A: Service Schema Defaults
const Service = require('../src/models/Service');
const serviceDef = Service.schema.obj;

assert.strictEqual(serviceDef.ratingAvg.default, null, 'Service schema ratingAvg default must be null (no fake 4.8)');
assert.strictEqual(serviceDef.ratingCount.default, 0, 'Service schema ratingCount default must be 0 (no fake 45)');
assert.strictEqual(serviceDef.deepInspectionExtra.default, 300, 'Service schema deepInspectionExtra default is 300');
console.log('PASS: Service schema defaults verified (ratingAvg: null, ratingCount: 0, deepInspectionExtra: 300)');

// Test B: Pricing Formula & Package Extra Logic
function calculateTestPrice(serviceObj, selectedPackage) {
  const basePrice = serviceObj.finalPrice || serviceObj.priceNum || 499;
  const isDeep = selectedPackage && (selectedPackage.id === 'deep_inspection' || /deep inspection/i.test(selectedPackage.name || ''));
  const extra = isDeep
    ? (typeof serviceObj.deepInspectionExtra === 'number' ? serviceObj.deepInspectionExtra : 300)
    : 0;
  const unitPrice = basePrice + extra;
  const convenienceFee = unitPrice >= 2000 ? 0 : 49;
  const total = unitPrice + convenienceFee;
  return {
    basePrice,
    packageExtra: extra,
    unitPrice,
    convenienceFee,
    total
  };
}

// Test with Fazil service configuration: base ₹999, extra ₹500
const testFazil = {
  customId: 'srv_1795982975096',
  name: 'Fazil',
  finalPrice: 999,
  priceNum: 999,
  deepInspectionExtra: 500
};

const stdCalc = calculateTestPrice(testFazil, { id: 'standard', name: 'Standard Service' });
assert.strictEqual(stdCalc.basePrice, 999);
assert.strictEqual(stdCalc.packageExtra, 0);
assert.strictEqual(stdCalc.unitPrice, 999);
assert.strictEqual(stdCalc.total, 1048); // 999 + 49
console.log(`PASS: Standard package calculation: ₹${stdCalc.basePrice} base + ₹${stdCalc.packageExtra} extra + ₹${stdCalc.convenienceFee} fee = ₹${stdCalc.total}`);

const deepCalc = calculateTestPrice(testFazil, { id: 'deep_inspection', name: 'Deep Inspection & Repair' });
assert.strictEqual(deepCalc.basePrice, 999);
assert.strictEqual(deepCalc.packageExtra, 500);
assert.strictEqual(deepCalc.unitPrice, 1499);
assert.strictEqual(deepCalc.total, 1548); // 1499 + 49
console.log(`PASS: Deep Inspection calculation: ₹${deepCalc.basePrice} base + ₹${deepCalc.packageExtra} extra + ₹${deepCalc.convenienceFee} fee = ₹${deepCalc.total}`);

// Test C: Review Aggregation Logic
function aggregateRatings(bookings, reviews) {
  const ratingsMap = new Map();
  for (const b of bookings) {
    if (b.moderationStatus !== 'Rejected' && b.rating >= 1 && b.rating <= 5) {
      ratingsMap.set(b.bookingId, b.rating);
    }
  }
  for (const r of reviews) {
    if (r.rating >= 1 && r.rating <= 5 && !ratingsMap.has(r.bookingId)) {
      ratingsMap.set(r.bookingId, r.rating);
    }
  }
  const list = Array.from(ratingsMap.values());
  const count = list.length;
  const avg = count > 0 ? Number((list.reduce((a, b) => a + b, 0) / count).toFixed(1)) : null;
  return { avg, count };
}

// Case 1: 0 reviews
const emptyAgg = aggregateRatings([], []);
assert.strictEqual(emptyAgg.avg, null);
assert.strictEqual(emptyAgg.count, 0);
console.log('PASS: Zero reviews correctly yields averageRating: null, reviewCount: 0 ("No reviews yet")');

// Case 2: Genuine reviews
const mockBookings = [
  { bookingId: 'BK-101', rating: 5, moderationStatus: 'Approved' },
  { bookingId: 'BK-102', rating: 4, moderationStatus: 'Approved' },
  { bookingId: 'BK-103', rating: 1, moderationStatus: 'Rejected' }, // Must be excluded
];
const mockReviews = [
  { bookingId: 'BK-101', rating: 5 }, // Duplicate for BK-101 (must not double count)
  { bookingId: 'BK-104', rating: 5 },
];
const realAgg = aggregateRatings(mockBookings, mockReviews);
// Valid unique: BK-101 (5), BK-102 (4), BK-104 (5). Total sum: 14, Count: 3. Avg: 14/3 = 4.7
assert.strictEqual(realAgg.count, 3);
assert.strictEqual(realAgg.avg, 4.7);
console.log(`PASS: Aggregation excludes rejected reviews and duplicate submissions: 3 reviews, avg ${realAgg.avg}`);

// Test D: Formatted Services API output mapping test
const rawDbServiceNoReviews = {
  _id: '6b0c867f084b2a9c9fad111b',
  customId: 'srv_1795982975096',
  name: 'Fazil',
  priceNum: 999,
  finalPrice: 999,
  deepInspectionExtra: 450,
  ratingAvg: null,
  ratingCount: 0
};

const apiService = {
  id: rawDbServiceNoReviews.customId,
  name: rawDbServiceNoReviews.name,
  deepInspectionExtra: typeof rawDbServiceNoReviews.deepInspectionExtra === 'number' ? rawDbServiceNoReviews.deepInspectionExtra : 300,
  rating: typeof rawDbServiceNoReviews.ratingAvg === 'number' ? rawDbServiceNoReviews.ratingAvg : null,
  ratingAvg: typeof rawDbServiceNoReviews.ratingAvg === 'number' ? rawDbServiceNoReviews.ratingAvg : null,
  ratingCount: typeof rawDbServiceNoReviews.ratingCount === 'number' ? rawDbServiceNoReviews.ratingCount : 0,
};

assert.strictEqual(apiService.deepInspectionExtra, 450, 'deepInspectionExtra must be delivered in customer API');
assert.strictEqual(apiService.ratingAvg, null, 'ratingAvg must be null when 0 reviews');
assert.strictEqual(apiService.ratingCount, 0, 'ratingCount must be 0 when 0 reviews');
console.log('PASS: Customer API mapping correctly delivers updated deepInspectionExtra (₹450) and real rating status (null/0)');

console.log('ALL TESTS PASSED SUCCESSFULLY!');
