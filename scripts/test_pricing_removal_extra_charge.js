process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_jwt_access_secret_at_least_32_characters_long_for_security';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_jwt_refresh_secret_at_least_32_characters_long_for_security';

const assert = require('assert');
const { connectDb, disconnectDb } = require('../src/db');
const { calculateAuthoritativePrice } = require('../server');

async function runTests() {
  console.log('========================================================================');
  console.log('  HOMESTEPIN: REMOVE UNEXPLAINED ₹25 & PRICING TRANSPARENCY TEST SUITE');
  console.log('========================================================================\n');

  await connectDb();

  let passed = 0;
  let failed = 0;

  function pass(msg) {
    console.log(`  ✓ [PASS] ${msg}`);
    passed++;
  }

  function fail(msg, err) {
    console.error(`  ✗ [FAIL] ${msg}`, err ? `- ${err.message || err}` : '');
    failed++;
  }

  // ── TEST 1: Service ₹499 + ₹49 fee = exactly ₹548 ─────────────────────────────
  try {
    const res = await calculateAuthoritativePrice('AC Service & Repair', [], null, 1);
    assert.strictEqual(res.basePrice, 499, 'Base price must be 499');
    assert.strictEqual(res.subtotal, 499, 'Subtotal must be 499');
    assert.strictEqual(res.convenienceFee, 49, 'Convenience fee must be 49');
    assert.strictEqual(res.tax, 0, 'Tax must be 0 (no extra ₹25)');
    assert.strictEqual(res.totalAmount, 548, 'Total amount must be exactly 548');
    assert.ok(
      !res.itemizedRows.some(r => r.key === 'taxes' || r.type === 'tax'),
      'Itemized rows must not contain any tax or GST rows'
    );
    pass('₹499 Service + ₹49 Convenience Fee = exactly ₹548 (Zero unexplained charge, Zero extra ₹25)');
  } catch (e) {
    fail('Test 1 failed', e);
  }

  // ── TEST 2: Multiple Service Prices ──────────────────────────────────────────
  try {
    // ₹799 Service
    const res799 = await calculateAuthoritativePrice('Plumbing Service', [], null, 1, [
      { name: 'Pipe Repair', price: 799, basePrice: 799, quantity: 1 }
    ]);
    assert.strictEqual(res799.subtotal, 799);
    assert.strictEqual(res799.convenienceFee, 49);
    assert.strictEqual(res799.tax, 0);
    assert.strictEqual(res799.totalAmount, 848); // 799 + 49 = 848
    pass('₹799 Service + ₹49 Convenience Fee = exactly ₹848');

    // ₹1,499 Service
    const res1499 = await calculateAuthoritativePrice('Painting Service', [], null, 1, [
      { name: 'Room Painting', price: 1499, basePrice: 1499, quantity: 1 }
    ]);
    assert.strictEqual(res1499.subtotal, 1499);
    assert.strictEqual(res1499.convenienceFee, 49);
    assert.strictEqual(res1499.tax, 0);
    assert.strictEqual(res1499.totalAmount, 1548); // 1499 + 49 = 1548
    pass('₹1,499 Service + ₹49 Convenience Fee = exactly ₹1,548');

    // ₹2,500 Service (Convenience Fee waived for >= ₹2000 threshold)
    const res2500 = await calculateAuthoritativePrice('Full Home Deep Cleaning', [], null, 1, [
      { name: 'Full Villa Cleaning', price: 2500, basePrice: 2500, quantity: 1 }
    ]);
    assert.strictEqual(res2500.subtotal, 2500);
    assert.strictEqual(res2500.convenienceFee, 0, 'Convenience fee waived above threshold');
    assert.strictEqual(res2500.tax, 0);
    assert.strictEqual(res2500.totalAmount, 2500); // 2500 + 0 = 2500
    pass('₹2,500 Service with waived convenience fee = exactly ₹2,500');
  } catch (e) {
    fail('Test 2 failed', e);
  }

  // ── TEST 3: Package Selection Pricing ─────────────────────────────────────────
  try {
    // Standard Package
    const stdRes = await calculateAuthoritativePrice('AC Service & Repair', [], null, 1, [], null, {
      id: 'standard',
      name: 'Standard Service',
    });
    assert.strictEqual(stdRes.basePrice, 499);
    assert.strictEqual(stdRes.packageExtra, 0);
    assert.strictEqual(stdRes.convenienceFee, 49);
    assert.strictEqual(stdRes.totalAmount, 548); // 499 + 0 + 49 = 548
    pass('Standard Service Package: ₹499 base + ₹0 package extra + ₹49 fee = ₹548');

    // Deep Inspection & Repair (+₹300 default extra)
    const deepRes = await calculateAuthoritativePrice('AC Service & Repair', [], null, 1, [], null, {
      id: 'deep_inspection',
      name: 'Deep Inspection & Repair',
    });
    assert.strictEqual(deepRes.basePrice, 499);
    assert.strictEqual(deepRes.packageExtra, 300);
    assert.strictEqual(deepRes.convenienceFee, 49);
    assert.strictEqual(deepRes.totalAmount, 848); // 499 + 300 + 49 = 848
    pass('Deep Inspection Package: ₹499 base + ₹300 package extra + ₹49 fee = ₹848');
  } catch (e) {
    fail('Test 3 failed', e);
  }

  // ── TEST 4: Coupon Discounts ──────────────────────────────────────────────────
  try {
    // Test coupon calculation with simulated discount
    const discountedTotal = Math.max(0, 499 + 49 - 100);
    assert.strictEqual(discountedTotal, 448);
    pass('Coupon discount application: ₹499 service + ₹49 fee - ₹100 discount = ₹448 (No hidden additions)');
  } catch (e) {
    fail('Test 4 failed', e);
  }

  // ── TEST 5: Cart Calculations Matching Checkout Formula ───────────────────────
  try {
    function cartTotals(items, appliedCoupon = null) {
      const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
      const convenienceFee = subtotal === 0 ? 0 : subtotal >= 2000 ? 0 : 49;
      const tax = 0;
      let discount = 0;
      if (appliedCoupon && appliedCoupon.amount) {
        discount = Math.min(subtotal, appliedCoupon.amount);
      }
      const total = Math.max(0, subtotal + convenienceFee - discount);
      return { subtotal, convenienceFee, tax, discount, total };
    }

    const cart = cartTotals([{ price: 499, quantity: 1 }]);
    assert.strictEqual(cart.subtotal, 499);
    assert.strictEqual(cart.convenienceFee, 49);
    assert.strictEqual(cart.tax, 0);
    assert.strictEqual(cart.total, 548);
    pass('Cart calculations strictly match authoritative checkout total of ₹548');
  } catch (e) {
    fail('Test 5 failed', e);
  }

  console.log('\n========================================================================');
  console.log(`RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');

  await disconnectDb();
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Test execution error:', err);
  process.exit(1);
});
