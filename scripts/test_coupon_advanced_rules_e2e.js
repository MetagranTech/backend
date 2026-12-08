#!/usr/bin/env node
const { MongoMemoryServer } = require('mongodb-memory-server');

let passed = 0;
let failed = 0;

function check(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}`);
  }
}

(async () => {
  process.env.NODE_ENV = 'test';
  const mainMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin' } });
  const finMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin_finance' } });
  process.env.MONGODB_URI = mainMongo.getUri();
  process.env.FINANCE_MONGODB_URI = finMongo.getUri();

  const { connectDb, disconnectDb } = require('../src/db');
  const { connectFinanceDb, disconnectFinanceDb } = require('../src/financeDb');
  await connectDb();
  await connectFinanceDb();

  const User = require('../src/models/User');
  const Booking = require('../src/models/Booking');
  const Coupon = require('../src/models/Coupon');
  const couponService = require('../src/services/couponService');

  try {
    const newCust = await User.create({
      customId: 'CUST-CPN-NEW', name: 'New Cust', email: 'cpn_new@example.com', phone: '+919900110001',
      passwordHash: 'test_hash', role: 'customer', status: 'active',
    });
    const retCust = await User.create({
      customId: 'CUST-CPN-RET', name: 'Returning Cust', email: 'cpn_ret@example.com', phone: '+919900110002',
      passwordHash: 'test_hash', role: 'customer', status: 'active',
    });
    await Booking.create({
      customId: 'BK-PRIOR-1', customer: retCust._id, customerId: retCust.customId,
      customerName: retCust.name, service: 'Plumbing Works', category: 'Plumbing',
      date: '2026-12-01', time: '10:00 AM', address: 'Trichy', latitude: 10.805, longitude: 78.6856, price: '₹249', priceNum: 249, status: 'COMPLETED',
    });

    // 1. Expired, Future-start, Inactive coupons
    await Coupon.insertMany([
      { code: 'EXPIRED10', percent: 10, active: true, expiresAt: new Date(Date.now() - 3600000) },
      { code: 'FUTURE10', percent: 10, active: true, startDate: new Date(Date.now() + 3600000) },
      { code: 'INACTIVE10', percent: 10, active: false },
      { code: 'RETURN50', amount: 50, active: true, existingCustomerOnly: true, minOrderAmount: 200 },
      { code: 'VIP100', amount: 100, active: true, eligibleCustomerIds: [newCust.customId], minOrderAmount: 200 },
      { code: 'ONLINEONLY', percent: 15, maxDiscount: 150, active: true, paymentMethods: ['ONLINE'], minOrderAmount: 200 },
      { code: 'ACONLY', amount: 75, active: true, eligibleCategories: ['AC & Climate'], eligibleServices: ['AC Service & Repair'], minOrderAmount: 200 },
      { code: 'NOSTACK', amount: 50, active: true, allowStacking: false, minOrderAmount: 200 },
    ]);

    const rExp = await couponService.validateCouponCode({ code: 'EXPIRED10', subtotal: 500 });
    check(!rExp.valid && rExp.code === 'COUPON_EXPIRED', 'Expired coupon rejected with COUPON_EXPIRED');

    const rFut = await couponService.validateCouponCode({ code: 'FUTURE10', subtotal: 500 });
    check(!rFut.valid && rFut.code === 'COUPON_NOT_STARTED', 'Future-start coupon rejected with COUPON_NOT_STARTED');

    const rInact = await couponService.validateCouponCode({ code: 'INACTIVE10', subtotal: 500 });
    check(!rInact.valid && rInact.code === 'COUPON_INACTIVE', 'Inactive coupon rejected with COUPON_INACTIVE');

    // 2. Existing-customer restriction
    const rNewOnReturn = await couponService.validateCouponCode({ code: 'RETURN50', customerId: newCust.customId, subtotal: 500 });
    const rRetOnReturn = await couponService.validateCouponCode({ code: 'RETURN50', customerId: retCust.customId, subtotal: 500 });
    check(!rNewOnReturn.valid && rNewOnReturn.code === 'EXISTING_CUSTOMER_ONLY', 'New customer rejected for existingCustomerOnly coupon');
    check(rRetOnReturn.valid && rRetOnReturn.discount === 50, 'Returning customer accepted for existingCustomerOnly coupon');

    // 3. Customer-specific restriction
    const rVipOk = await couponService.validateCouponCode({ code: 'VIP100', customerId: newCust.customId, subtotal: 500 });
    const rVipNo = await couponService.validateCouponCode({ code: 'VIP100', customerId: retCust.customId, subtotal: 500 });
    check(rVipOk.valid && rVipOk.discount === 100, 'Whitelisted customer accepted for customer-specific coupon');
    check(!rVipNo.valid && rVipNo.code === 'CUSTOMER_NOT_ELIGIBLE', 'Non-whitelisted customer rejected for customer-specific coupon');

    // 4. Payment method restriction
    const rCod = await couponService.validateCouponCode({ code: 'ONLINEONLY', customerId: newCust.customId, subtotal: 1000, paymentMethod: 'COD' });
    const rOnline = await couponService.validateCouponCode({ code: 'ONLINEONLY', customerId: newCust.customId, subtotal: 1000, paymentMethod: 'ONLINE' });
    check(!rCod.valid && rCod.code === 'PAYMENT_METHOD_NOT_ELIGIBLE', 'COD rejected for ONLINE-only coupon');
    check(rOnline.valid && rOnline.discount === 150 && rOnline.breakdown?.finalPayableAmount === 850, 'ONLINE accepted with accurate discount & breakdown');

    // 5. Service & Category restriction
    const rPlumb = await couponService.validateCouponCode({ code: 'ACONLY', subtotal: 500, service: 'Plumbing Works', category: 'Plumbing' });
    const rAc = await couponService.validateCouponCode({ code: 'ACONLY', subtotal: 500, service: 'AC Service & Repair', category: 'AC & Climate' });
    check(!rPlumb.valid && rPlumb.code === 'CATEGORY_MISMATCH', 'Wrong category rejected for category/service-specific coupon');
    check(rAc.valid && rAc.discount === 75, 'Matching category/service accepted');

    // 6. Stacking restriction
    const rStack = await couponService.validateCouponCode({ code: 'NOSTACK', subtotal: 500, existingAppliedCodes: ['WELCOME50'] });
    check(!rStack.valid && rStack.code === 'STACKING_NOT_ALLOWED', 'Stacking rejected when allowStacking=false');
  } finally {
    await disconnectFinanceDb();
    await disconnectDb();
    await finMongo.stop();
    await mainMongo.stop();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
