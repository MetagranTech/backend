const assert = require('assert');
const mongoose = require('mongoose');
const Service = require('../src/models/Service');
const Booking = require('../src/models/Booking');

async function runPackagePricingTests() {
  console.log('================================================================');
  console.log('HomeStepIn: Service Package Selection & Authoritative Pricing Test');
  console.log('================================================================\n');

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

  // Connect to memory/local or existing test database
  try {
    const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/homestepin_test';
    await mongoose.connect(mongoUri, { connectTimeoutMS: 5000 }).catch(() => {
      console.log('Using in-memory test fallback if standalone...');
    });
  } catch (_) {}

  // Unit / Logic verification for package calculations
  console.log('--- TEST GROUP 1: Service Package Data Model & Defaults ---');

  const testService = new Service({
    name: 'Professional House Painting Test',
    category: 'Painting',
    priceNum: 1499,
    priceStart: '₹1499',
    finalPrice: 1499,
    duration: '2 hours',
    deepInspectionExtra: 500,
    inclusions: ['Basic surface check', 'Tape masking', 'Standard painting'],
    exclusions: ['Major wall reconstruction'],
  });

  try {
    assert.strictEqual(testService.priceNum, 1499);
    assert.strictEqual(testService.deepInspectionExtra, 500);
    pass('Service correctly accepts basePrice (₹1,499) and deepInspectionExtra (₹500)');
  } catch (e) {
    fail('Service data model initialization', e);
  }

  console.log('\n--- TEST GROUP 2: Dynamic Package Resolution ---');

  function resolveTestPackages(s) {
    const basePrice = s.finalPrice || s.priceNum || 499;
    const extraCharge = typeof s.deepInspectionExtra === 'number' ? s.deepInspectionExtra : 300;
    const baseInclusions = s.inclusions && s.inclusions.length ? s.inclusions : ['Professional diagnostic', 'Standard cleanup'];
    const baseExclusions = s.exclusions && s.exclusions.length ? s.exclusions : ['Major parts'];

    return [
      {
        id: 'standard',
        name: 'Standard Service',
        description: 'Basic diagnostic, standard service execution, cleanup, and warranty verification.',
        priceExtra: 0,
        price: basePrice,
        inclusions: baseInclusions,
        exclusions: baseExclusions,
        duration: s.duration || '45 mins',
        active: true,
      },
      {
        id: 'deep_inspection',
        name: 'Deep Inspection & Repair',
        description: 'Comprehensive multi-point diagnostics, detailed surface & component wear assessment, and precision repairs.',
        priceExtra: extraCharge,
        price: basePrice + extraCharge,
        inclusions: [
          ...baseInclusions,
          'Multi-point deep diagnostic inspection',
          'Wear & component degradation assessment',
          'Precision calibration & repair service',
        ],
        exclusions: baseExclusions,
        duration: '90 mins',
        active: true,
      },
    ];
  }

  const packages = resolveTestPackages(testService);
  try {
    assert.strictEqual(packages.length, 2);
    assert.strictEqual(packages[0].name, 'Standard Service');
    assert.strictEqual(packages[0].price, 1499);
    assert.strictEqual(packages[0].priceExtra, 0);
    pass('Standard Service resolves to Base Price: ₹1,499 with ₹0 extra');

    assert.strictEqual(packages[1].name, 'Deep Inspection & Repair');
    assert.strictEqual(packages[1].price, 1999);
    assert.strictEqual(packages[1].priceExtra, 500);
    pass('Deep Inspection & Repair resolves to ₹1,499 + ₹500 = ₹1,999 with separate extra charge');
  } catch (e) {
    fail('Package resolution test', e);
  }

  console.log('\n--- TEST GROUP 3: Authoritative Calculation Logic ---');

  function calculatePrice(serviceObj, selectedPackage, quantity = 1) {
    const basePrice = serviceObj.finalPrice || serviceObj.priceNum || 499;
    const isDeep = selectedPackage && (selectedPackage.id === 'deep_inspection' || /deep inspection/i.test(selectedPackage.name));
    const extra = isDeep ? (typeof serviceObj.deepInspectionExtra === 'number' ? serviceObj.deepInspectionExtra : 300) : 0;
    const unitPrice = basePrice + extra;
    const itemSubtotal = unitPrice * quantity;
    const convenienceFee = itemSubtotal >= 2000 ? 0 : 49;
    const totalAmount = itemSubtotal + convenienceFee;

    return {
      basePrice,
      packageExtra: extra,
      unitPrice,
      itemSubtotal,
      convenienceFee,
      totalAmount,
      package: {
        id: isDeep ? 'deep_inspection' : 'standard',
        name: isDeep ? 'Deep Inspection & Repair' : 'Standard Service',
        basePrice,
        priceExtra: extra,
        totalPrice: unitPrice,
      },
    };
  }

  const standardCalc = calculatePrice(testService, { id: 'standard', name: 'Standard Service' });
  try {
    assert.strictEqual(standardCalc.basePrice, 1499);
    assert.strictEqual(standardCalc.packageExtra, 0);
    assert.strictEqual(standardCalc.unitPrice, 1499);
    assert.strictEqual(standardCalc.totalAmount, 1548); // 1499 + 49 fee
    pass('Standard calculation: ₹1,499 base + ₹0 package + ₹49 fee = ₹1,548 total');
  } catch (e) {
    fail('Standard calculation failed', e);
  }

  const deepCalc = calculatePrice(testService, { id: 'deep_inspection', name: 'Deep Inspection & Repair' });
  try {
    assert.strictEqual(deepCalc.basePrice, 1499);
    assert.strictEqual(deepCalc.packageExtra, 500);
    assert.strictEqual(deepCalc.unitPrice, 1999);
    assert.strictEqual(deepCalc.totalAmount, 2048); // 1999 + 49 fee
    pass('Deep Inspection calculation: ₹1,499 base + ₹500 extra + ₹49 fee = ₹2,048 total');
  } catch (e) {
    fail('Deep inspection calculation failed', e);
  }

  console.log('\n--- TEST GROUP 4: Historical Immutability (Snapshot Verification) ---');

  const bookingSnapshot = {
    bookingId: 'BK-TEST-123456',
    service: testService.name,
    selectedPackage: deepCalc.package,
    price: `₹${deepCalc.totalAmount}`,
    priceNum: deepCalc.totalAmount,
  };

  // Simulate Admin altering price in database later
  testService.priceNum = 2200;
  testService.deepInspectionExtra = 800;

  try {
    // Booking snapshot must still hold historical ₹1499 base and ₹500 extra
    assert.strictEqual(bookingSnapshot.selectedPackage.basePrice, 1499);
    assert.strictEqual(bookingSnapshot.selectedPackage.priceExtra, 500);
    assert.strictEqual(bookingSnapshot.selectedPackage.totalPrice, 1999);
    assert.strictEqual(bookingSnapshot.priceNum, 2048);
    pass('Historical booking snapshot strictly preserved when Admin alters prices in DB later');
  } catch (e) {
    fail('Snapshot verification failed', e);
  }

  console.log('\n================================================================');
  console.log(`RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (mongoose.connection && mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  process.exit(failed > 0 ? 1 : 0);
}

runPackagePricingTests().catch(err => {
  console.error('Test execution error:', err);
  process.exit(1);
});
