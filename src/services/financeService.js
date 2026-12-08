const crypto = require('crypto');
const FinanceOutbox = require('../models/FinanceOutbox');
const { getFinanceConnection, connectFinanceDb } = require('../financeDb');
const { getFinanceModels } = require('../models/financeModels');
const cloudinaryService = require('./cloudinaryService');

function roundInr(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function toPaise(amountInr) {
  const num = Number(amountInr);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function fromPaise(paise) {
  const num = Number(paise);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num) / 100;
}

function genId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function getModels() {
  const conn = getFinanceConnection();
  if (!conn || conn.readyState !== 1) {
    const err = new Error('Finance database is temporarily unavailable.');
    err.code = 'FINANCE_DB_UNAVAILABLE';
    err.status = 503;
    throw err;
  }
  return getFinanceModels(conn);
}

async function getOrCreatePartnerAccount(models, partnerId, partnerName = '') {
  let account = await models.PartnerFinancialAccount.findOne({ partnerId: String(partnerId) });
  if (!account) {
    try {
      account = await models.PartnerFinancialAccount.create({
        partnerId: String(partnerId),
        partnerName: partnerName || '',
      });
    } catch (dup) {
      if (dup && dup.code === 11000) {
        account = await models.PartnerFinancialAccount.findOne({ partnerId: String(partnerId) });
      } else {
        throw dup;
      }
    }
  } else if (partnerName && !account.partnerName) {
    account.partnerName = partnerName;
    await account.save();
  }
  return account;
}

async function getActiveCommissionConfig(asOfDate = new Date(), { bootstrap = true } = {}) {
  const models = getModels();
  const targetDate = asOfDate instanceof Date ? asOfDate : new Date(asOfDate);

  const active = await models.PlatformCommission.findOne({
    isActive: true,
    effectiveFrom: { $lte: targetDate },
  })
    .sort({ effectiveFrom: -1, createdAt: -1 })
    .lean();

  if (active) {
    return active;
  }

  // Fallback to any configured policy if effectiveFrom is in future or initial setup
  const anyPolicy = await models.PlatformCommission.findOne({ isActive: true })
    .sort({ createdAt: -1 })
    .lean();

  if (anyPolicy) {
    return anyPolicy;
  }

  if (!bootstrap) {
    return null;
  }

  // Bootstrap initial policy from environment if DB has zero policies yet
  const initialRate = Number(process.env.INITIAL_PLATFORM_COMMISSION_PERCENT);
  const safeRate = Number.isFinite(initialRate) && initialRate >= 0 && initialRate <= 100 ? roundInr(initialRate) : 15;

  const created = await models.PlatformCommission.create({
    commissionId: genId('comm'),
    ratePercent: safeRate,
    effectiveFrom: new Date('2024-01-01T00:00:00.000Z'),
    isActive: true,
    updatedBy: 'system_bootstrap',
    reason: 'Initial platform commission configuration (admin-editable)',
  });

  return created.toObject();
}

async function setCommissionConfig({ ratePercent, effectiveFrom, adminId, reason }) {
  const rate = Number(ratePercent);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    const err = new Error('Commission rate must be between 0 and 100.');
    err.status = 400;
    throw err;
  }
  if (!adminId) {
    const err = new Error('Admin identity is required.');
    err.status = 403;
    throw err;
  }

  const models = getModels();
  const effectiveDate = effectiveFrom ? new Date(effectiveFrom) : new Date();
  if (Number.isNaN(effectiveDate.getTime())) {
    const err = new Error('Invalid effectiveFrom date.');
    err.status = 400;
    throw err;
  }

  const prev = await models.PlatformCommission.findOne({ isActive: true }).sort({ createdAt: -1 }).lean();

  const created = await models.PlatformCommission.create({
    commissionId: genId('comm'),
    ratePercent: roundInr(rate),
    effectiveFrom: effectiveDate,
    isActive: true,
    updatedBy: String(adminId),
    reason: (reason && String(reason).trim()) || 'Admin updated platform commission rate',
  });

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'COMMISSION_CONFIG_UPDATED',
    actorId: String(adminId),
    actorRole: 'admin',
    amount: roundInr(rate),
    beforeState: prev ? { ratePercent: prev.ratePercent, effectiveFrom: prev.effectiveFrom } : null,
    afterState: { ratePercent: created.ratePercent, effectiveFrom: created.effectiveFrom },
    metadata: { reason: created.reason, commissionId: created.commissionId },
  });

  return created;
}

/**
 * Enqueue a COD collection event in the Main DB FinanceOutbox (idempotent).
 */
async function enqueueCodCollectionEvent({ booking, payment, collectedBy, collectedAt }) {
  const bookingId = String(booking.customId || booking._id);
  const partnerId = String(booking.providerId || booking.worker || collectedBy);
  const amount = roundInr(
    payment?.amount ||
      booking.codConfirmedAmount ||
      booking.priceNum ||
      (typeof booking.price === 'string' ? parseFloat(booking.price.replace(/[^0-9.]/g, '')) : 0)
  );

  if (!bookingId || !partnerId || amount <= 0) {
    throw new Error('Invalid booking, partnerId, or amount for COD finance event.');
  }

  const eventId = `fin_cod_${bookingId}`;
  const existing = await FinanceOutbox.findOne({ eventId });
  if (existing) {
    if (existing.status !== 'SYNCED') {
      setImmediate(() => {
        processFinanceOutbox().catch(() => {});
      });
    }
    return existing;
  }

  const doc = await FinanceOutbox.create({
    eventId,
    eventType: 'COD_COLLECTION',
    bookingId,
    partnerId,
    customerId: String(booking.customerId || booking.customer || ''),
    amount,
    payload: {
      bookingId,
      partnerId,
      partnerName: booking.providerName || '',
      customerId: String(booking.customerId || booking.customer || ''),
      service: booking.service || 'Home Service',
      amount,
      paymentId: payment?.customId || null,
      collectedBy: String(collectedBy || partnerId),
      collectedAt: (collectedAt || new Date()).toISOString(),
    },
    status: 'PENDING',
    attempts: 0,
    nextRetryAt: new Date(),
  });

  setImmediate(() => {
    processFinanceOutbox().catch(() => {});
  });

  return doc;
}

let activeFinanceOutboxPromise = null;
let financeOutboxNeedsAnotherPass = false;

async function processSingleOutboxEvent(job) {
  const models = getModels();
  const payload = job.payload || {};
  const bookingId = String(job.bookingId);
  const partnerId = String(job.partnerId);
  const grossAmount = roundInr(job.amount);
  const collectedAt = payload.collectedAt ? new Date(payload.collectedAt) : new Date();

  const account = await getOrCreatePartnerAccount(models, partnerId, payload.partnerName || '');

  // Idempotency check in Finance DB: has this bookingId already been recorded?
  const existingCollection = await models.CODCollection.findOne({ bookingId }).lean();
  const existingEarning = await models.PartnerEarning.findOne({ bookingId }).lean();

  if (existingCollection && existingEarning) {
    return { alreadySynced: true, bookingId };
  }

  const commissionPolicy = await getActiveCommissionConfig(collectedAt);
  const ratePercent = roundInr(commissionPolicy.ratePercent);
  const commissionAmount = roundInr((grossAmount * ratePercent) / 100);
  const netAmount = roundInr(grossAmount - commissionAmount);

  if (!existingCollection) {
    try {
      await models.CODCollection.create({
        collectionId: genId('codc'),
        eventId: `${job.eventId}_cod`,
        bookingId,
        partnerId,
        customerId: payload.customerId || null,
        amount: grossAmount,
        currency: 'INR',
        collectedBy: String(payload.collectedBy || partnerId),
        collectedAt,
        status: 'COLLECTED',
      });
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }

  if (!existingEarning) {
    try {
      await models.PartnerEarning.create({
        earningId: genId('earn'),
        eventId: `${job.eventId}_earn`,
        bookingId,
        partnerId,
        customerId: payload.customerId || null,
        service: payload.service || 'Home Service',
        grossAmount,
        commissionRatePercent: ratePercent,
        commissionAmount,
        netAmount,
        currency: 'INR',
        status: 'EARNED',
        earnedAt: collectedAt,
      });
    } catch (e) {
      if (e.code !== 11000) throw e;
    }

    // Append-only FinancialLedger entries (with unique eventIds to prevent duplicate ledger impact)
    const beforeOutstanding = roundInr(account.outstandingCommission);
    const afterOutstanding = roundInr(beforeOutstanding + commissionAmount);
    const beforeNet = roundInr(account.netEarnings);
    const afterNet = roundInr(beforeNet + netAmount);

    const ledgerEntries = [
      {
        ledgerId: genId('led'),
        eventId: `${job.eventId}_led_cod`,
        partnerId,
        bookingId,
        entryType: 'COD_COLLECTED',
        direction: 'CREDIT',
        amount: grossAmount,
        currency: 'INR',
        balanceBefore: roundInr(account.totalCodCollected),
        balanceAfter: roundInr(account.totalCodCollected + grossAmount),
        description: `COD cash collected for Booking #${bookingId} (${payload.service || 'Service'})`,
        actorId: String(payload.collectedBy || partnerId),
        actorRole: 'worker',
        metadata: { commissionRatePercent: ratePercent },
      },
      {
        ledgerId: genId('led'),
        eventId: `${job.eventId}_led_comm`,
        partnerId,
        bookingId,
        entryType: 'COMMISSION_ACCRUED',
        direction: 'DEBIT',
        amount: commissionAmount,
        currency: 'INR',
        balanceBefore: beforeOutstanding,
        balanceAfter: afterOutstanding,
        description: `Platform commission (${ratePercent}%) payable on Booking #${bookingId}`,
        actorId: 'system_finance',
        actorRole: 'system',
        metadata: { ratePercent, grossAmount },
      },
      {
        ledgerId: genId('led'),
        eventId: `${job.eventId}_led_net`,
        partnerId,
        bookingId,
        entryType: 'PARTNER_NET_EARNING',
        direction: 'CREDIT',
        amount: netAmount,
        currency: 'INR',
        balanceBefore: beforeNet,
        balanceAfter: afterNet,
        description: `Partner net earning for Booking #${bookingId}`,
        actorId: 'system_finance',
        actorRole: 'system',
        metadata: { ratePercent, grossAmount, commissionAmount },
      },
    ];

    for (const entry of ledgerEntries) {
      try {
        await models.FinancialLedger.create(entry);
      } catch (e) {
        if (e.code !== 11000) throw e;
      }
    }

    // Update PartnerFinancialAccount summary atomically
    await models.PartnerFinancialAccount.updateOne(
      { partnerId },
      {
        $inc: {
          totalCodCollected: grossAmount,
          grossEarnings: grossAmount,
          netEarnings: netAmount,
          totalCommissionPayable: commissionAmount,
          outstandingCommission: commissionAmount,
          completedCodBookingsCount: 1,
        },
        $set: { lastReconciledAt: new Date() },
      }
    );

    await models.FinancialAuditLog.create({
      auditId: genId('faud'),
      action: 'COD_EVENT_SYNCED_TO_FINANCE',
      actorId: String(payload.collectedBy || partnerId),
      actorRole: 'system',
      partnerId,
      bookingId,
      amount: grossAmount,
      beforeState: { outstandingCommission: beforeOutstanding, netEarnings: beforeNet },
      afterState: { outstandingCommission: afterOutstanding, netEarnings: afterNet },
      metadata: { ratePercent, commissionAmount, netAmount },
    });
  }

  return { synced: true, bookingId, grossAmount, commissionAmount, netAmount };
}

const FINANCE_OUTBOX_WORKER_ID = `fin_worker_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const FINANCE_OUTBOX_LOCK_TIMEOUT_MS = Number(process.env.FINANCE_OUTBOX_LOCK_TIMEOUT_MS || 60000);

async function processFinanceOutbox() {
  if (activeFinanceOutboxPromise) {
    financeOutboxNeedsAnotherPass = true;
    return activeFinanceOutboxPromise;
  }

  activeFinanceOutboxPromise = (async () => {
    let processed = 0;
    let failed = 0;

    try {
      // Ensure Finance DB is reachable before claiming
      try {
        await connectFinanceDb();
      } catch (connErr) {
        return { processed: 0, failed: 0, error: connErr.message };
      }

      do {
        financeOutboxNeedsAnotherPass = false;
        const now = new Date();
        const staleLockThreshold = new Date(Date.now() - FINANCE_OUTBOX_LOCK_TIMEOUT_MS);

        // Recover abandoned locks from crashed/restarted instances
        await FinanceOutbox.updateMany(
          {
            status: 'PROCESSING',
            lockedAt: { $lt: staleLockThreshold },
            attempts: { $lt: 20 },
          },
          {
            $set: {
              status: 'PENDING',
              lockedBy: null,
              lockedAt: null,
              lastError: 'Recovered from stale finance outbox lock after processor restart',
            },
          }
        );

        const BATCH_SIZE = 50;
        for (let i = 0; i < BATCH_SIZE; i++) {
          const locked = await FinanceOutbox.findOneAndUpdate(
            {
              status: { $in: ['PENDING', 'FAILED'] },
              nextRetryAt: { $lte: now },
              attempts: { $lt: 20 },
            },
            {
              $set: {
                status: 'PROCESSING',
                lockedBy: FINANCE_OUTBOX_WORKER_ID,
                lockedAt: new Date(),
              },
              $inc: { attempts: 1 },
            },
            { returnDocument: 'after', sort: { nextRetryAt: 1, createdAt: 1 } }
          );
          if (!locked) break;

          try {
            await processSingleOutboxEvent(locked);
            await FinanceOutbox.updateOne(
              { _id: locked._id, lockedBy: FINANCE_OUTBOX_WORKER_ID, status: 'PROCESSING' },
              {
                $set: {
                  status: 'SYNCED',
                  syncedAt: new Date(),
                  lockedBy: null,
                  lockedAt: null,
                  lastError: null,
                },
              }
            );
            processed++;
          } catch (err) {
            const delayMs = Math.min(300000, Math.pow(2, locked.attempts) * 1000);
            await FinanceOutbox.updateOne(
              { _id: locked._id, lockedBy: FINANCE_OUTBOX_WORKER_ID },
              {
                $set: {
                  status: 'FAILED',
                  lockedBy: null,
                  lockedAt: null,
                  lastError: err.message,
                  nextRetryAt: new Date(Date.now() + delayMs),
                },
              }
            );
            failed++;
          }
        }
      } while (financeOutboxNeedsAnotherPass);
    } finally {
      activeFinanceOutboxPromise = null;
    }

    return { processed, failed };
  })();

  return activeFinanceOutboxPromise;
}

/**
 * Reconcile Main DB completed COD bookings/payments with Finance DB.
 */
async function reconcileFinanceDatabase({ BookingModel, PaymentModel }) {
  await connectFinanceDb();
  const models = getModels();

  const paidCodBookings = await BookingModel.find({
    paymentStatus: { $in: ['PAID', 'COD_COLLECTED'] },
    $or: [{ paymentMethod: 'CASH_ON_DELIVERY' }, { codCollectedAt: { $ne: null } }],
  }).lean();

  let enqueuedCount = 0;
  for (const b of paidCodBookings) {
    const bKey = String(b.customId || b._id);
    const existing = await models.CODCollection.findOne({ bookingId: bKey }).lean();
    if (!existing) {
      const pay = PaymentModel
        ? await PaymentModel.findOne({ bookingId: bKey, method: 'CASH_ON_DELIVERY' }).lean()
        : null;
      await enqueueCodCollectionEvent({
        booking: b,
        payment: pay,
        collectedBy: b.codCollectedBy || b.providerId,
        collectedAt: b.codCollectedAt || b.finishedAt || b.updatedAt || new Date(),
      });
      enqueuedCount++;
    }
  }

  const outboxRes = await processFinanceOutbox();
  return {
    checkedBookings: paidCodBookings.length,
    missingEnqueued: enqueuedCount,
    ...outboxRes,
  };
}

// ── Partner APIs ──────────────────────────────────────────────────────

function getIstDateBoundaries(now = new Date()) {
  const IST_OFFSET_MS = 330 * 60 * 1000;
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();
  const dayOfWeek = istNow.getUTCDay() || 7; // Monday = 1 ... Sunday = 7

  const startOfToday = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - IST_OFFSET_MS);
  const startOfWeek = new Date(Date.UTC(y, m, d - dayOfWeek + 1, 0, 0, 0, 0) - IST_OFFSET_MS);
  const startOfMonth = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - IST_OFFSET_MS);
  return { startOfToday, startOfWeek, startOfMonth };
}

async function getPartnerPeriodEarnings(partnerId, now = new Date()) {
  const models = getModels();
  const pid = String(partnerId);
  const { startOfToday, startOfWeek, startOfMonth } = getIstDateBoundaries(now);

  const earnings = await models.PartnerEarning.find({ partnerId: pid, status: 'EARNED' }).lean();
  let todayPaise = 0;
  let weekPaise = 0;
  let monthPaise = 0;
  let totalNetPaise = 0;
  let totalGrossPaise = 0;
  let totalCommissionPaise = 0;
  let todayCompletedCount = 0;

  for (const e of earnings) {
    const grossP = toPaise(e.grossAmount);
    const commP = toPaise(e.commissionAmount);
    const netP = Math.max(0, grossP - commP);
    totalGrossPaise += grossP;
    totalCommissionPaise += commP;
    totalNetPaise += netP;

    const dt = e.earnedAt ? new Date(e.earnedAt) : new Date(e.createdAt || now);
    if (dt >= startOfToday) {
      todayPaise += netP;
      todayCompletedCount++;
    }
    if (dt >= startOfWeek) weekPaise += netP;
    if (dt >= startOfMonth) monthPaise += netP;
  }

  return {
    todayEarnings: fromPaise(todayPaise),
    weekEarnings: fromPaise(weekPaise),
    monthEarnings: fromPaise(monthPaise),
    totalEarnings: fromPaise(totalNetPaise),
    totalGrossEarnings: fromPaise(totalGrossPaise),
    totalCommissionGenerated: fromPaise(totalCommissionPaise),
    todayCompletedCount,
    completedCount: earnings.length,
  };
}

async function getPartnerFinancialSummary(partnerId) {
  const models = getModels();
  const pid = String(partnerId);
  const [rawAccount, activeCommission, pendingSettlementDocs, upiSettings] = await Promise.all([
    getOrCreatePartnerAccount(models, pid),
    getActiveCommissionConfig(),
    models.PartnerAdminSettlement.find({
      partnerId: pid,
      status: { $in: ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] },
    })
      .select('amount')
      .lean(),
    models.AdminUpiSettings.findOne({ settingsId: 'default' }).lean(),
  ]);

  const { enrichedAccounts } = await computeAuthoritativePartnerLedgers(models, [
    rawAccount.toObject ? rawAccount.toObject() : rawAccount,
  ]);
  const account = enrichedAccounts[0] || rawAccount;

  const grossPaise = toPaise(account.grossEarnings);
  const generatedPaise = toPaise(account.commissionGenerated ?? account.totalCommissionPayable);
  const codPaise = toPaise(account.totalCodCollected);
  const authoritativeNetPaise = Math.max(0, grossPaise - generatedPaise);
  const pendingVerificationPaise = pendingSettlementDocs.reduce((sum, s) => sum + toPaise(s.amount), 0);

  return {
    partnerId: pid,
    currency: 'INR',
    totalCodCollected: fromPaise(codPaise),
    totalCustomerOnlinePayments: Math.max(0, fromPaise(grossPaise - codPaise)),
    grossEarnings: fromPaise(grossPaise),
    netEarnings: fromPaise(authoritativeNetPaise),
    totalCommissionPayable: fromPaise(generatedPaise),
    totalCommissionGenerated: fromPaise(generatedPaise),
    commissionPaid: fromPaise(toPaise(account.commissionPaid)),
    outstandingCommission: Math.max(0, fromPaise(toPaise(account.outstandingCommission))),
    pendingVerificationAmount: fromPaise(pendingVerificationPaise),
    overdueCommission: Math.max(0, fromPaise(toPaise(account.overdueCommission))),
    totalCommissionWaived: fromPaise(toPaise(account.totalCommissionWaived)),
    totalAdjustments: fromPaise(toPaise(account.totalAdjustments)),
    totalSettlements: fromPaise(toPaise(account.totalSettlements)),
    pendingSettlementsCount: pendingSettlementDocs.length,
    completedCodBookingsCount: account.completedCodBookingsCount || 0,
    currentCommissionRatePercent: roundInr(activeCommission.ratePercent),
    restrictionStatus: account.restrictionStatus || 'ACTIVE',
    restrictionReason: account.restrictionReason || null,
    restrictedAt: account.restrictedAt || null,
    lastPaymentAt: account.lastPaymentAt || null,
    lastReconciledAt: account.lastReconciledAt,
    upiSettings: upiSettings
      ? {
          upiId: upiSettings.upiId || '',
          payeeName: upiSettings.payeeName || '',
          paymentPhone: upiSettings.paymentPhone || '',
          qrImageUrl: upiSettings.qrImageUrl || '',
          instructions: upiSettings.instructions || '',
          paymentDeadlineDays: upiSettings.paymentDeadlineDays ?? 7,
          gracePeriodDays: upiSettings.gracePeriodDays ?? 3,
          isEnabled: upiSettings.isEnabled !== false,
          configured: Boolean(upiSettings.upiId && String(upiSettings.upiId).trim()) && upiSettings.isEnabled !== false,
        }
      : {
          upiId: '',
          payeeName: '',
          paymentPhone: '',
          qrImageUrl: '',
          instructions: 'Pay commission via GPay/UPI and submit your UTR reference for Admin verification.',
          paymentDeadlineDays: 7,
          gracePeriodDays: 3,
          isEnabled: false,
          configured: false,
        },
  };
}

async function getPartnerFinancialHistory(partnerId, { page = 1, limit = 20, startDate, endDate, section } = {}) {
  const models = getModels();
  const pid = String(partnerId);
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skipNum = (pageNum - 1) * limitNum;

  const query = { partnerId: pid };
  if (startDate || endDate) {
    query.earnedAt = {};
    if (startDate) query.earnedAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.earnedAt.$lte = end;
    }
  }

  const mapTx = e => ({
    earningId: e.earningId,
    bookingId: e.bookingId,
    service: e.service,
    codCollectedAmount: roundInr(e.grossAmount),
    commissionRatePercent: roundInr(e.commissionRatePercent),
    commissionAmount: roundInr(e.commissionAmount),
    netAmount: roundInr(e.netAmount),
    status: e.status,
    transactionDate: e.earnedAt,
  });

  if (section === 'transactions') {
    const [earnings, total] = await Promise.all([
      models.PartnerEarning.find(query).sort({ earnedAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.PartnerEarning.countDocuments(query),
    ]);
    return {
      transactions: earnings.map(mapTx),
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  if (section === 'settlements') {
    const [settlements, total] = await Promise.all([
      models.PartnerAdminSettlement.find({ partnerId: pid }).sort({ submittedAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.PartnerAdminSettlement.countDocuments({ partnerId: pid }),
    ]);
    return {
      settlements,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  if (section === 'ledger') {
    const [ledger, total] = await Promise.all([
      models.FinancialLedger.find({ partnerId: pid }).sort({ createdAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.FinancialLedger.countDocuments({ partnerId: pid }),
    ]);
    return {
      ledger,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  const [earnings, total, settlements, settlementsTotal, ledger, ledgerTotal] = await Promise.all([
    models.PartnerEarning.find(query)
      .sort({ earnedAt: -1, _id: -1 })
      .skip(skipNum)
      .limit(limitNum)
      .lean(),
    models.PartnerEarning.countDocuments(query),
    models.PartnerAdminSettlement.find({ partnerId: pid }).sort({ submittedAt: -1, _id: -1 }).limit(limitNum).lean(),
    models.PartnerAdminSettlement.countDocuments({ partnerId: pid }),
    models.FinancialLedger.find({ partnerId: pid }).sort({ createdAt: -1, _id: -1 }).limit(limitNum).lean(),
    models.FinancialLedger.countDocuments({ partnerId: pid }),
  ]);

  return {
    transactions: earnings.map(mapTx),
    settlements,
    ledger,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
    settlementsPagination: {
      page: 1,
      limit: limitNum,
      total: settlementsTotal,
      totalPages: Math.ceil(settlementsTotal / limitNum) || 1,
    },
    ledgerPagination: {
      page: 1,
      limit: limitNum,
      total: ledgerTotal,
      totalPages: Math.ceil(ledgerTotal / limitNum) || 1,
    },
  };
}

async function submitPartnerSettlement(partnerId, { amount, paymentMethod, utrReference, paymentProofUrl, cloudinaryPublicId, cloudinaryResourceType, paymentDate, notes, idempotencyKey }) {
  const models = getModels();
  const pid = String(partnerId);
  const amt = roundInr(amount);

  if (!Number.isFinite(amt) || amt <= 0) {
    const err = new Error('Settlement amount must be a positive number.');
    err.status = 400;
    throw err;
  }

  const method = String(paymentMethod || '').toUpperCase();
  if (!['UPI', 'GPAY', 'BANK_TRANSFER'].includes(method)) {
    const err = new Error('Payment method must be UPI, GPAY, or BANK_TRANSFER.');
    err.status = 400;
    throw err;
  }

  const utr = String(utrReference || '').trim();
  const proof = String(paymentProofUrl || '').trim();
  if (!utr && !proof) {
    const err = new Error('Provide at least one payment proof: UTR/reference number or payment screenshot.');
    err.status = 400;
    err.code = 'MISSING_PAYMENT_PROOF';
    throw err;
  }
  if (utr && utr.length < 4) {
    const err = new Error('If provided, UTR / transaction reference number must be at least 4 characters.');
    err.status = 400;
    throw err;
  }

  if (idempotencyKey) {
    const existing = await models.PartnerAdminSettlement.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
    if (existing) {
      return existing;
    }
  }

  const account = await getOrCreatePartnerAccount(models, pid);
  const activeUpi = await models.AdminUpiSettings.findOne({ settingsId: 'default' }).lean();
  if ((method === 'UPI' || method === 'GPAY') && activeUpi && activeUpi.isEnabled === false) {
    const err = new Error('Commission UPI payment destination is currently disabled by Admin.');
    err.status = 400;
    err.code = 'UPI_DESTINATION_DISABLED';
    throw err;
  }

  const outstandingPaise = toPaise(account.outstandingCommission);
  const claimPaise = toPaise(amt);
  if (claimPaise > outstandingPaise + 1) {
    const err = new Error(`Settlement amount (₹${amt}) exceeds your outstanding commission balance (₹${fromPaise(outstandingPaise)}).`);
    err.status = 400;
    throw err;
  }

  const utrNormalized = utr ? utr.toUpperCase() : null;
  if (utrNormalized) {
    const duplicateUtr = await models.PartnerAdminSettlement.findOne({
      utrReferenceNormalized: utrNormalized,
      status: { $in: ['PENDING', 'APPROVED', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] },
    }).lean();
    if (duplicateUtr) {
      const err = new Error(`UTR / reference "${utr}" has already been submitted or verified.`);
      err.status = 409;
      err.code = 'DUPLICATE_UTR';
      throw err;
    }
  }

  const cleanCloudinaryId =
    proof && proof.includes('res.cloudinary.com') && String(cloudinaryPublicId || '').startsWith('homestepin/payment-proofs/')
      ? String(cloudinaryPublicId).trim()
      : null;

  // Always created as PENDING — never auto-marked as received!
  const settlement = await models.PartnerAdminSettlement.create({
    settlementId: genId('settle'),
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
    partnerId: pid,
    amount: fromPaise(claimPaise),
    currency: 'INR',
    paymentMethod: method,
    utrReference: utr,
    utrReferenceNormalized: utrNormalized,
    destinationUpiId: activeUpi?.upiId || null,
    destinationPayeeName: activeUpi?.payeeName || null,
    paymentProofUrl: proof || null,
    cloudinaryPublicId: cleanCloudinaryId,
    cloudinaryFolder: cleanCloudinaryId ? 'homestepin/payment-proofs' : null,
    cloudinaryResourceType: cleanCloudinaryId ? String(cloudinaryResourceType || 'image') : null,
    cloudinaryUploadedAt: cleanCloudinaryId ? new Date() : null,
    proofStorageStatus: cleanCloudinaryId || (proof && proof.includes('res.cloudinary.com'))
      ? 'CLOUDINARY_STORED'
      : 'TEMPORARY',
    paymentDate: paymentDate && !Number.isNaN(Date.parse(String(paymentDate))) ? new Date(String(paymentDate)) : new Date(),
    notes: notes ? String(notes).trim() : '',
    claimType: 'PARTNER_CLAIM',
    status: 'PENDING',
    submittedAt: new Date(),
  });

  await models.PartnerFinancialAccount.updateOne(
    { partnerId: pid },
    { $inc: { pendingSettlementsCount: 1 } }
  );

  await models.FinancialLedger.create({
    ledgerId: genId('led'),
    eventId: `claim_sub_${settlement.settlementId}`,
    partnerId: pid,
    settlementId: settlement.settlementId,
    entryType: 'COMMISSION_CLAIM_SUBMITTED',
    direction: 'CREDIT',
    amount: fromPaise(claimPaise),
    currency: 'INR',
    balanceBefore: fromPaise(outstandingPaise),
    balanceAfter: fromPaise(outstandingPaise),
    description: `Partner submitted ${method} payment claim (UTR: ${utr}) — awaiting Admin verification`,
    actorId: pid,
    actorRole: 'worker',
    metadata: { utrReference: utr, paymentMethod: method },
  });

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'SETTLEMENT_SUBMITTED',
    actorId: pid,
    actorRole: 'worker',
    partnerId: pid,
    settlementId: settlement.settlementId,
    amount: fromPaise(claimPaise),
    afterState: { status: 'PENDING', paymentMethod: method, utrReference: utr },
  });

  return settlement;
}

// ── Admin APIs ────────────────────────────────────────────────────────

async function computeAuthoritativePartnerLedgers(models, accounts) {
  const [earnings, allSettlements, adjustments, historicalRzp] = await Promise.all([
    models.PartnerEarning.find({ status: 'EARNED' }).lean(),
    models.PartnerAdminSettlement.find({}).lean(),
    models.FinancialAdjustment.find({}).lean(),
    models.PartnerCommissionPayment.find({ status: 'CAPTURED' }).lean(),
  ]);

  const byPartner = new Map();
  const ensure = pid => {
    const k = String(pid);
    if (!byPartner.has(k)) {
      byPartner.set(k, {
        codPaise: 0,
        grossPaise: 0,
        netPaise: 0,
        generatedPaise: 0,
        verifiedManualPaise: 0,
        historicalRzpPaise: 0,
        creditsPaise: 0,
        debitsPaise: 0,
        waiversPaise: 0,
        correctionsPaise: 0,
        pendingClaimsCount: 0,
        pendingClaimsPaise: 0,
        latestRatePercent: null,
        latestEarnedAt: null,
        lastPaymentAt: null,
      });
    }
    return byPartner.get(k);
  };

  for (const acc of accounts) {
    ensure(acc.partnerId);
  }

  for (const e of earnings) {
    const p = ensure(e.partnerId);
    p.codPaise += toPaise(e.grossAmount);
    p.grossPaise += toPaise(e.grossAmount);
    p.netPaise += toPaise(e.netAmount);
    p.generatedPaise += toPaise(e.commissionAmount);
    if (!p.latestEarnedAt || new Date(e.earnedAt) > new Date(p.latestEarnedAt)) {
      p.latestEarnedAt = e.earnedAt;
      p.latestRatePercent = roundInr(e.commissionRatePercent);
    }
  }

  for (const s of allSettlements) {
    const p = ensure(s.partnerId);
    if (s.status === 'APPROVED') {
      const amtPaise = toPaise(s.verifiedAmount || s.amount);
      p.verifiedManualPaise += amtPaise;
      const payDt = s.reviewedAt || s.paymentDate || s.submittedAt;
      if (payDt && (!p.lastPaymentAt || new Date(payDt) > new Date(p.lastPaymentAt))) {
        p.lastPaymentAt = payDt;
      }
    } else if (s.status === 'PENDING' || s.status === 'INFO_REQUESTED' || s.status === 'MORE_INFO_REQUIRED') {
      p.pendingClaimsCount += 1;
      p.pendingClaimsPaise += toPaise(s.amount);
    }
  }

  for (const r of historicalRzp) {
    const p = ensure(r.partnerId);
    p.historicalRzpPaise += toPaise(r.amount);
    const payDt = r.capturedAt || r.verifiedAt || r.createdAt;
    if (payDt && (!p.lastPaymentAt || new Date(payDt) > new Date(p.lastPaymentAt))) {
      p.lastPaymentAt = payDt;
    }
  }

  for (const adj of adjustments) {
    const p = ensure(adj.partnerId);
    const amtPaise = toPaise(adj.amount);
    const t = String(adj.type || '').toUpperCase();
    if (t === 'CREDIT' || t === 'MANUAL_SUBTRACT') p.creditsPaise += amtPaise;
    else if (t === 'DEBIT' || t === 'MANUAL_ADD') p.debitsPaise += amtPaise;
    else if (t === 'WAIVER') p.waiversPaise += amtPaise;
    else if (t === 'CORRECTION') p.correctionsPaise += amtPaise;
  }

  const warnings = [];
  const enrichedAccounts = accounts.map(acc => {
    const pid = String(acc.partnerId);
    const p = ensure(pid);

    // Authoritative formula:
    // Outstanding = Commission Generated + Debit Adjustments - Verified Payments - Credits - Waivers (- Corrections)
    const totalPaidPaise = p.verifiedManualPaise + p.historicalRzpPaise;
    const rawCalculatedOutstandingPaise =
      p.generatedPaise +
      p.debitsPaise -
      totalPaidPaise -
      p.creditsPaise -
      p.waiversPaise -
      p.correctionsPaise;

    const displayedOutstandingPaise = Math.max(0, rawCalculatedOutstandingPaise);
    const cachedOutstandingPaise = toPaise(acc.outstandingCommission);

    let warningMsg = null;
    if (rawCalculatedOutstandingPaise < 0) {
      warningMsg = `Negative calculated outstanding (₹${fromPaise(rawCalculatedOutstandingPaise)}) clamped to ₹0.00.`;
    } else if (Math.abs(displayedOutstandingPaise - cachedOutstandingPaise) > 1) {
      warningMsg = `Cached account balance (₹${fromPaise(cachedOutstandingPaise)}) differs from ledger-calculated balance (₹${fromPaise(displayedOutstandingPaise)}).`;
    }

    if (warningMsg) {
      warnings.push({
        partnerId: pid,
        partnerName: acc.partnerName || pid,
        cachedOutstanding: fromPaise(cachedOutstandingPaise),
        calculatedOutstanding: fromPaise(rawCalculatedOutstandingPaise),
        message: warningMsg,
      });
    }

    const outstandingInr = fromPaise(displayedOutstandingPaise);
    const generatedInr = fromPaise(p.generatedPaise);
    const paidManualInr = fromPaise(p.verifiedManualPaise);
    const paidRzpInr = fromPaise(p.historicalRzpPaise);
    const paidTotalInr = fromPaise(totalPaidPaise);

    let paymentStatus = 'PAID';
    if (acc.restrictionStatus === 'COMMISSION_PAYMENT_HOLD') {
      paymentStatus = 'ON_HOLD';
    } else if (toPaise(acc.overdueCommission) > 0 && outstandingInr > 0) {
      paymentStatus = 'OVERDUE';
    } else if (outstandingInr > 0 && paidTotalInr > 0) {
      paymentStatus = 'PARTIAL';
    } else if (outstandingInr > 0) {
      paymentStatus = 'UNPAID';
    }

    return {
      ...acc,
      totalCodCollected: fromPaise(p.codPaise || toPaise(acc.totalCodCollected)),
      grossEarnings: fromPaise(p.grossPaise || toPaise(acc.grossEarnings)),
      netEarnings: fromPaise(p.netPaise || toPaise(acc.netEarnings)),
      totalCommissionPayable: generatedInr,
      commissionGenerated: generatedInr,
      commissionPaid: paidTotalInr,
      manualCommissionPaid: paidManualInr,
      historicalRazorpayPaid: paidRzpInr,
      totalCommissionWaived: fromPaise(p.waiversPaise),
      totalManualCredits: fromPaise(p.creditsPaise),
      totalManualDebits: fromPaise(p.debitsPaise),
      totalCorrections: fromPaise(p.correctionsPaise),
      outstandingCommission: outstandingInr,
      rawCalculatedOutstanding: fromPaise(rawCalculatedOutstandingPaise),
      cachedOutstandingCommission: fromPaise(cachedOutstandingPaise),
      pendingSettlementsCount: p.pendingClaimsCount,
      pendingSettlementsAmount: fromPaise(p.pendingClaimsPaise),
      latestCommissionRatePercent: p.latestRatePercent,
      lastPaymentAt: p.lastPaymentAt || acc.lastPaymentAt || null,
      paymentStatus,
      reconciliationWarning: warningMsg,
    };
  });

  return { enrichedAccounts, warnings };
}

async function getAdminFinanceOverview() {
  const models = getModels();
  const [accounts, pendingSettlements, approvedSettlements, activeCommission, pendingOutboxCount, financeRecordCounts] = await Promise.all([
    models.PartnerFinancialAccount.find({}).sort({ outstandingCommission: -1 }).lean(),
    models.PartnerAdminSettlement.find({ status: { $in: ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] } }).sort({ submittedAt: -1 }).lean(),
    models.PartnerAdminSettlement.find({ status: 'APPROVED' }).sort({ reviewedAt: -1 }).limit(50).lean(),
    getActiveCommissionConfig(new Date(), { bootstrap: false }),
    FinanceOutbox.countDocuments({ status: { $in: ['PENDING', 'FAILED'] } }),
    Promise.all([
      models.PartnerFinancialAccount.countDocuments({}),
      models.PartnerEarning.countDocuments({}),
      models.PartnerAdminSettlement.countDocuments({}),
      models.PlatformCommission.countDocuments({}),
      models.FinancialAdjustment.countDocuments({}),
      models.FinancialLedger.countDocuments({}),
      models.FinancialAuditLog.countDocuments({}),
    ]),
  ]);

  const { enrichedAccounts, warnings } = await computeAuthoritativePartnerLedgers(models, accounts);

  const totalsPaise = enrichedAccounts.reduce(
    (acc, a) => {
      acc.cod += toPaise(a.totalCodCollected);
      acc.gross += toPaise(a.grossEarnings);
      acc.net += toPaise(a.netEarnings);
      acc.generated += toPaise(a.commissionGenerated);
      acc.manualPaid += toPaise(a.manualCommissionPaid);
      acc.rzpPaid += toPaise(a.historicalRazorpayPaid);
      acc.totalPaid += toPaise(a.commissionPaid);
      acc.credits += toPaise(a.totalManualCredits);
      acc.debits += toPaise(a.totalManualDebits);
      acc.waivers += toPaise(a.totalCommissionWaived);
      acc.corrections += toPaise(a.totalCorrections);
      acc.rawOutstanding += toPaise(a.rawCalculatedOutstanding);
      acc.displayedOutstanding += toPaise(a.outstandingCommission);
      return acc;
    },
    {
      cod: 0,
      gross: 0,
      net: 0,
      generated: 0,
      manualPaid: 0,
      rzpPaid: 0,
      totalPaid: 0,
      credits: 0,
      debits: 0,
      waivers: 0,
      corrections: 0,
      rawOutstanding: 0,
      displayedOutstanding: 0,
    }
  );

  const totals = {
    totalCodCollected: fromPaise(totalsPaise.cod),
    totalGrossEarnings: fromPaise(totalsPaise.gross),
    totalNetEarnings: fromPaise(totalsPaise.net),
    totalCommissionPayable: fromPaise(totalsPaise.generated),
    totalCommissionGenerated: fromPaise(totalsPaise.generated),
    totalCommissionReceived: fromPaise(totalsPaise.manualPaid),
    totalCommissionPaid: fromPaise(totalsPaise.totalPaid),
    totalHistoricalRazorpayReceived: fromPaise(totalsPaise.rzpPaid),
    totalOutstandingCommission: fromPaise(totalsPaise.displayedOutstanding),
    totalApprovedSettlementsAmount: fromPaise(totalsPaise.manualPaid),
  };

  const formulaCalculatedOutstanding = fromPaise(
    totalsPaise.generated +
      totalsPaise.debits -
      totalsPaise.totalPaid -
      totalsPaise.credits -
      totalsPaise.waivers -
      totalsPaise.corrections
  );
  const reconciliationDifference = fromPaise(
    toPaise(formulaCalculatedOutstanding) - totalsPaise.displayedOutstanding
  );

  return {
    currency: 'INR',
    dataState: financeRecordCounts.some(count => count > 0) ? 'loaded' : 'empty',
    overview: {
      ...totals,
      pendingSettlementsCount: pendingSettlements.length,
      approvedSettlementsCount: approvedSettlements.length,
      partnerAccountsCount: enrichedAccounts.length,
      pendingSyncEventsCount: pendingOutboxCount,
    },
    reconciliation: {
      sumCommissionGenerated: fromPaise(totalsPaise.generated),
      sumVerifiedManualPayments: fromPaise(totalsPaise.manualPaid),
      sumHistoricalRazorpayPayments: fromPaise(totalsPaise.rzpPaid),
      sumCredits: fromPaise(totalsPaise.credits),
      sumDebits: fromPaise(totalsPaise.debits),
      sumWaivers: fromPaise(totalsPaise.waivers),
      sumCorrections: fromPaise(totalsPaise.corrections),
      calculatedOutstanding: formulaCalculatedOutstanding,
      displayedOutstanding: totals.totalOutstandingCommission,
      difference: reconciliationDifference,
      warnings,
      isBalanced: warnings.length === 0 && Math.abs(reconciliationDifference) < 0.01,
    },
    commissionConfig: activeCommission,
    partnerAccounts: enrichedAccounts,
    pendingSettlements,
    recentApprovedSettlements: approvedSettlements,
  };
}

const COMMISSION_LEDGER_ENTRY_TYPES = [
  'COMMISSION_ACCRUED',
  'COMMISSION_PAYMENT_UPI',
  'COMMISSION_PAYMENT_RAZORPAY',
  'MANUAL_ADD',
  'MANUAL_SUBTRACT',
  'ADJUSTMENT_CREDIT',
  'ADJUSTMENT_DEBIT',
  'COMMISSION_WAIVER',
  'COMMISSION_CORRECTION',
];

async function getAdminPartnerAccount(partnerId, { section, page = 1, limit = 50 } = {}) {
  const models = getModels();
  const pid = String(partnerId);
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
  const skipNum = (pageNum - 1) * limitNum;

  if (section === 'cod') {
    const codTotal = await models.CODCollection.countDocuments({ partnerId: pid });
    if (codTotal > 0) {
      const codCollections = await models.CODCollection.find({ partnerId: pid })
        .sort({ collectedAt: -1, createdAt: -1, _id: -1 })
        .skip(skipNum)
        .limit(limitNum)
        .lean();
      return {
        codHistory: codCollections,
        earnings: [],
        pagination: { page: pageNum, limit: limitNum, total: codTotal, totalPages: Math.ceil(codTotal / limitNum) || 1 },
      };
    }
    const codEarningQuery = { partnerId: pid, $or: [{ paymentMethod: 'COD' }, { paymentMethod: { $exists: false } }] };
    const [codEarnings, fallbackTotal] = await Promise.all([
      models.PartnerEarning.find(codEarningQuery).sort({ earnedAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.PartnerEarning.countDocuments(codEarningQuery),
    ]);
    return {
      codHistory: [],
      earnings: codEarnings,
      pagination: { page: pageNum, limit: limitNum, total: fallbackTotal, totalPages: Math.ceil(fallbackTotal / limitNum) || 1 },
    };
  }

  if (section === 'commission') {
    const ledgerQuery = { partnerId: pid, entryType: { $in: COMMISSION_LEDGER_ENTRY_TYPES } };
    const [ledger, total] = await Promise.all([
      models.FinancialLedger.find(ledgerQuery).sort({ createdAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.FinancialLedger.countDocuments(ledgerQuery),
    ]);
    const bookingIds = Array.from(new Set(ledger.map(l => String(l.bookingId || '')).filter(Boolean)));
    const earnings = bookingIds.length
      ? await models.PartnerEarning.find({ partnerId: pid, bookingId: { $in: bookingIds } }).lean()
      : [];
    return {
      ledger,
      earnings,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  if (section === 'settlements') {
    const [settlements, total] = await Promise.all([
      models.PartnerAdminSettlement.find({ partnerId: pid }).sort({ submittedAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.PartnerAdminSettlement.countDocuments({ partnerId: pid }),
    ]);
    return {
      settlements,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  if (section === 'earnings') {
    const [earnings, total] = await Promise.all([
      models.PartnerEarning.find({ partnerId: pid }).sort({ earnedAt: -1, _id: -1 }).skip(skipNum).limit(limitNum).lean(),
      models.PartnerEarning.countDocuments({ partnerId: pid }),
    ]);
    return {
      earnings,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) || 1 },
    };
  }

  const initialLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const rawAccount = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  const [
    earnings,
    earningsTotal,
    codCollections,
    codTotal,
    settlements,
    settlementsTotal,
    adjustments,
    ledger,
    commissionTotal,
    historicalRazorpayPayments,
  ] = await Promise.all([
    models.PartnerEarning.find({ partnerId: pid }).sort({ earnedAt: -1, _id: -1 }).limit(initialLimit).lean(),
    models.PartnerEarning.countDocuments({ partnerId: pid }),
    models.CODCollection.find({ partnerId: pid }).sort({ collectedAt: -1, createdAt: -1, _id: -1 }).limit(initialLimit).lean(),
    models.CODCollection.countDocuments({ partnerId: pid }),
    models.PartnerAdminSettlement.find({ partnerId: pid }).sort({ submittedAt: -1, _id: -1 }).limit(initialLimit).lean(),
    models.PartnerAdminSettlement.countDocuments({ partnerId: pid }),
    models.FinancialAdjustment.find({ partnerId: pid }).sort({ createdAt: -1, _id: -1 }).limit(initialLimit).lean(),
    models.FinancialLedger.find({ partnerId: pid, entryType: { $in: COMMISSION_LEDGER_ENTRY_TYPES } })
      .sort({ createdAt: -1, _id: -1 })
      .limit(initialLimit)
      .lean(),
    models.FinancialLedger.countDocuments({ partnerId: pid, entryType: { $in: COMMISSION_LEDGER_ENTRY_TYPES } }),
    models.PartnerCommissionPayment.find({ partnerId: pid }).sort({ createdAt: -1, _id: -1 }).limit(initialLimit).lean(),
  ]);

  let account = rawAccount;
  if (rawAccount) {
    const { enrichedAccounts } = await computeAuthoritativePartnerLedgers(models, [rawAccount]);
    account = enrichedAccounts[0] || rawAccount;
  }

  const effectiveCodTotal = codTotal > 0 ? codTotal : earningsTotal;

  return {
    account,
    earnings,
    codHistory: codCollections,
    settlements,
    adjustments,
    ledger,
    historicalRazorpayPayments,
    pagination: {
      cod: { page: 1, limit: initialLimit, total: effectiveCodTotal, totalPages: Math.ceil(effectiveCodTotal / initialLimit) || 1 },
      commission: { page: 1, limit: initialLimit, total: commissionTotal, totalPages: Math.ceil(commissionTotal / initialLimit) || 1 },
      settlements: { page: 1, limit: initialLimit, total: settlementsTotal, totalPages: Math.ceil(settlementsTotal / initialLimit) || 1 },
      earnings: { page: 1, limit: initialLimit, total: earningsTotal, totalPages: Math.ceil(earningsTotal / initialLimit) || 1 },
    },
  };
}

async function reviewSettlement(
  settlementId,
  { action, adminId, reason, partnerId, confirmedAmount, idempotent = false, proofUploader, proofDeleter }
) {
  const models = getModels();
  const sid = String(settlementId || '').trim();
  if (!sid) {
    const err = new Error('Settlement ID is required.');
    err.status = 400;
    throw err;
  }
  const act = String(action || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(act)) {
    const err = new Error('Action must be APPROVE or REJECT.');
    err.status = 400;
    throw err;
  }
  if (act === 'REJECT' && (!reason || !String(reason).trim())) {
    const err = new Error('A rejection reason is mandatory.');
    err.status = 400;
    throw err;
  }

  const existingPre = await models.PartnerAdminSettlement.findOne({ settlementId: sid }).lean();
  if (!existingPre) {
    const err = new Error('Settlement request not found.');
    err.status = 404;
    throw err;
  }
  if (partnerId && String(existingPre.partnerId) !== String(partnerId)) {
    const err = new Error('Payment proof does not belong to the selected partner.');
    err.status = 403;
    throw err;
  }
  if (existingPre.status === 'APPROVED') {
    if (act === 'APPROVE' && idempotent) {
      return { ...existingPre, alreadyConfirmed: true };
    }
    const err = new Error('Settlement has already been approved. Duplicate review prevented.');
    err.status = 409;
    err.code = 'DUPLICATE_SETTLEMENT_REVIEW';
    throw err;
  }
  if (!['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'].includes(existingPre.status)) {
    const err = new Error(`Settlement has already been ${existingPre.status.toLowerCase()}. Duplicate review prevented.`);
    err.status = 409;
    err.code = 'DUPLICATE_SETTLEMENT_REVIEW';
    throw err;
  }

  const rawAccount = await getOrCreatePartnerAccount(models, existingPre.partnerId);
  const { enrichedAccounts } = await computeAuthoritativePartnerLedgers(models, [rawAccount]);
  const authoritativeAccount = enrichedAccounts[0] || rawAccount;
  const beforeOutstandingPaise = toPaise(authoritativeAccount.outstandingCommission);
  const beforeOutstanding = fromPaise(beforeOutstandingPaise);

  let uploadResult = null;
  let previousTempProofUrl = existingPre.paymentProofUrl || null;
  const uploader = proofUploader || cloudinaryService.uploadPaymentProof;
  const deleter = proofDeleter || cloudinaryService.deleteTemporaryProofFile;

  const originalClaimedAmount = roundInr(existingPre.amount);
  let confirmedAmtPaise = toPaise(existingPre.verifiedAmount || existingPre.amount);

  if (act === 'APPROVE') {
    if (confirmedAmount !== undefined && confirmedAmount !== null && String(confirmedAmount).trim() !== '') {
      const parsed = Number(confirmedAmount);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        const err = new Error('Confirmed amount must be a valid number greater than ₹0.');
        err.status = 400;
        err.code = 'INVALID_CONFIRMED_AMOUNT';
        throw err;
      }
      confirmedAmtPaise = toPaise(parsed);
    }
    if (confirmedAmtPaise <= 0) {
      const err = new Error('Payment amount must be positive.');
      err.status = 400;
      err.code = 'INVALID_CONFIRMED_AMOUNT';
      throw err;
    }
    if (confirmedAmtPaise > beforeOutstandingPaise + 1) {
      const err = new Error(
        `Confirmed payment amount (₹${fromPaise(confirmedAmtPaise)}) exceeds partner outstanding commission (₹${beforeOutstanding}).`
      );
      err.status = 400;
      err.code = 'AMOUNT_EXCEEDS_OUTSTANDING';
      throw err;
    }

    // Step 6-7: Upload screenshot to Cloudinary BEFORE confirming payment or deducting commission
    if (existingPre.paymentProofUrl && !existingPre.cloudinaryPublicId) {
      await models.PartnerAdminSettlement.updateOne(
        { settlementId: sid },
        { $set: { proofStorageStatus: 'UPLOADING', proofUploadError: null } }
      );
      try {
        uploadResult = await uploader(existingPre.paymentProofUrl, {
          public_id: `proof_${existingPre.settlementId}`,
        });
        if (!uploadResult || !uploadResult.secure_url || !uploadResult.public_id) {
          const err = new Error('Cloudinary upload failed to return permanent URL and public ID.');
          err.status = 502;
          err.code = 'CLOUDINARY_UPLOAD_FAILED';
          throw err;
        }
      } catch (uploadErr) {
        await models.PartnerAdminSettlement.updateOne(
          { settlementId: sid },
          {
            $set: {
              proofStorageStatus: 'UPLOAD_FAILED',
              proofUploadError: uploadErr.message || 'Cloudinary upload failed.',
            },
          }
        );
        throw uploadErr;
      }
    }
  }

  const targetStatus = act === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  const confirmedAmt = fromPaise(confirmedAmtPaise);
  const updateSet = {
    status: targetStatus,
    reviewedBy: String(adminId),
    reviewedAt: new Date(),
    rejectionReason: act === 'REJECT' ? String(reason).trim() : null,
  };
  if (act === 'APPROVE') {
    // Preserve original partner-claimed `amount`; store Admin-confirmed amount in `verifiedAmount`.
    updateSet.verifiedAmount = confirmedAmt;
  }
  if (uploadResult) {
    updateSet.paymentProofUrl = uploadResult.secure_url;
    updateSet.cloudinaryPublicId = uploadResult.public_id;
    updateSet.cloudinaryAssetId = uploadResult.asset_id || null;
    updateSet.cloudinaryFolder = uploadResult.folder || 'homestepin/payment-proofs';
    updateSet.cloudinaryResourceType = uploadResult.resource_type || 'image';
    updateSet.cloudinaryUploadedAt = new Date();
    updateSet.proofStorageStatus = 'CLOUDINARY_STORED';
    updateSet.proofUploadError = null;
    updateSet.previousTempProofUrl = previousTempProofUrl;
    updateSet.tempProofCleanupStatus = previousTempProofUrl ? 'PENDING' : 'NONE';
  }

  // Atomic transition from PENDING to APPROVED/REJECTED prevents duplicate approval race conditions
  const locked = await models.PartnerAdminSettlement.findOneAndUpdate(
    { settlementId: sid, status: { $in: ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] } },
    { $set: updateSet },
    { new: true }
  );

  if (!locked) {
    const existing = await models.PartnerAdminSettlement.findOne({ settlementId: sid }).lean();
    if (!existing) {
      const err = new Error('Settlement request not found.');
      err.status = 404;
      throw err;
    }
    if (existing.status === 'APPROVED' && act === 'APPROVE' && idempotent) {
      return { ...existing, alreadyConfirmed: true };
    }
    const err = new Error(`Settlement has already been ${existing.status.toLowerCase()}. Duplicate review prevented.`);
    err.status = 409;
    err.code = 'DUPLICATE_SETTLEMENT_REVIEW';
    throw err;
  }

  if (act === 'APPROVE') {
    const verifiedAmtPaise = toPaise(locked.verifiedAmount || locked.amount);
    const afterOutstandingPaise = Math.max(0, beforeOutstandingPaise - verifiedAmtPaise);
    const afterOutstanding = fromPaise(afterOutstandingPaise);
    const amt = fromPaise(verifiedAmtPaise);
    const amountDifference = roundInr(amt - originalClaimedAmount);
    const diffLabel =
      Math.abs(amountDifference) > 0.009
        ? ` (Claimed: ₹${originalClaimedAmount}, Admin Confirmed: ₹${amt})`
        : '';

    const setFields = {
      outstandingCommission: afterOutstanding,
      overdueCommission:
        afterOutstanding <= 0
          ? 0
          : Math.min(fromPaise(toPaise(authoritativeAccount.overdueCommission)), afterOutstanding),
      lastPaymentAt: new Date(),
      lastReconciledAt: new Date(),
    };
    if (afterOutstanding <= 0 && authoritativeAccount.restrictionStatus === 'COMMISSION_PAYMENT_HOLD') {
      setFields.restrictionStatus = 'ACTIVE';
      setFields.restrictionReason = null;
      setFields.restrictedAt = null;
    }

    await models.PartnerFinancialAccount.updateOne(
      { partnerId: locked.partnerId },
      {
        $inc: {
          commissionPaid: amt,
          totalSettlements: amt,
          pendingSettlementsCount: -1,
        },
        $set: setFields,
      }
    );

    await models.FinancialLedger.create({
      ledgerId: genId('led'),
      eventId: `settle_app_${locked.settlementId}`,
      partnerId: locked.partnerId,
      settlementId: locked.settlementId,
      entryType: 'COMMISSION_PAYMENT_UPI',
      direction: 'CREDIT',
      amount: amt,
      currency: 'INR',
      balanceBefore: beforeOutstanding,
      balanceAfter: afterOutstanding,
      description: `Admin verified partner ${locked.paymentMethod} payment ${locked.settlementId}${locked.utrReference ? ` (UTR: ${locked.utrReference})` : ' (Screenshot Proof)'}${diffLabel}`,
      actorId: String(adminId),
      actorRole: 'admin',
      metadata: {
        utrReference: locked.utrReference,
        paymentMethod: locked.paymentMethod,
        paymentProofUrl: locked.paymentProofUrl,
        cloudinaryPublicId: locked.cloudinaryPublicId || null,
        originalClaimedAmount,
        confirmedAmount: amt,
        amountDifference,
      },
    });

    await models.FinancialAuditLog.create({
      auditId: genId('faud'),
      action: 'SETTLEMENT_APPROVED',
      actorId: String(adminId),
      actorRole: 'admin',
      partnerId: locked.partnerId,
      settlementId: locked.settlementId,
      amount: amt,
      beforeState: {
        outstandingCommission: beforeOutstanding,
        status: existingPre.status,
        originalClaimedAmount,
      },
      afterState: {
        outstandingCommission: afterOutstanding,
        status: 'APPROVED',
        originalClaimedAmount,
        confirmedAmount: amt,
        amountDifference,
        cloudinaryPublicId: locked.cloudinaryPublicId || null,
      },
    });

    // Step 9: Delete temporary screenshot ONLY after Cloudinary upload & DB updates succeed
    if (uploadResult && previousTempProofUrl) {
      const cleanupRes = await deleter(previousTempProofUrl);
      if (cleanupRes && cleanupRes.reason === 'cleanup_failed') {
        await models.PartnerAdminSettlement.updateOne(
          { settlementId: locked.settlementId },
          {
            $set: {
              tempProofCleanupStatus: 'FAILED',
              tempProofCleanupError: cleanupRes.error || 'Failed to delete temporary proof file.',
            },
          }
        );
        const outObj = locked.toObject ? locked.toObject() : { ...locked };
        outObj.tempProofCleanupStatus = 'FAILED';
        outObj.tempProofCleanupError = cleanupRes.error || 'Failed to delete temporary proof file.';
        outObj.cleanupWarning = `Payment confirmed & stored in Cloudinary, but temp cleanup failed: ${outObj.tempProofCleanupError}`;
        return outObj;
      }
      await models.PartnerAdminSettlement.updateOne(
        { settlementId: locked.settlementId },
        {
          $set: {
            tempProofCleanupStatus: cleanupRes?.deleted ? 'CLEANED' : 'NONE',
            tempProofCleanupError: null,
          },
        }
      );
    }
  } else {
    await models.PartnerFinancialAccount.updateOne(
      { partnerId: locked.partnerId },
      { $inc: { pendingSettlementsCount: -1 } }
    );

    await models.FinancialLedger.create({
      ledgerId: genId('led'),
      eventId: `claim_rej_${locked.settlementId}`,
      partnerId: locked.partnerId,
      settlementId: locked.settlementId,
      entryType: 'COMMISSION_CLAIM_REJECTED',
      direction: 'DEBIT',
      amount: roundInr(locked.amount),
      currency: 'INR',
      balanceBefore: beforeOutstanding,
      balanceAfter: beforeOutstanding,
      description: `Admin rejected partner payment claim ${locked.settlementId}: ${locked.rejectionReason}`,
      actorId: String(adminId),
      actorRole: 'admin',
      metadata: { utrReference: locked.utrReference, rejectionReason: locked.rejectionReason },
    });

    await models.FinancialAuditLog.create({
      auditId: genId('faud'),
      action: 'SETTLEMENT_REJECTED',
      actorId: String(adminId),
      actorRole: 'admin',
      partnerId: locked.partnerId,
      settlementId: locked.settlementId,
      amount: roundInr(locked.amount),
      beforeState: { status: existingPre.status },
      afterState: { status: 'REJECTED', rejectionReason: locked.rejectionReason },
    });
  }

  return locked;
}

async function createAdminAdjustment({ partnerId, type, amount, reason, adminId, idempotencyKey }) {
  const models = getModels();
  const pid = String(partnerId || '').trim();
  const adjType = String(type || '').toUpperCase();
  const amt = roundInr(amount);
  const cleanReason = String(reason || '').trim();

  if (!pid) {
    const err = new Error('Partner ID is required.');
    err.status = 400;
    throw err;
  }
  if (!['CREDIT', 'DEBIT'].includes(adjType)) {
    const err = new Error('Adjustment type must be CREDIT or DEBIT.');
    err.status = 400;
    throw err;
  }
  if (!Number.isFinite(amt) || amt <= 0) {
    const err = new Error('Adjustment amount must be positive.');
    err.status = 400;
    throw err;
  }
  if (!cleanReason || cleanReason.length < 3) {
    const err = new Error('A mandatory reason is required for financial adjustments.');
    err.status = 400;
    throw err;
  }
  if (!adminId) {
    const err = new Error('Admin identity is mandatory.');
    err.status = 403;
    throw err;
  }

  const idemKey = idempotencyKey ? String(idempotencyKey) : genId('adj_idem');
  const existing = await models.FinancialAdjustment.findOne({ idempotencyKey: idemKey }).lean();
  if (existing) {
    return existing;
  }

  const account = await getOrCreatePartnerAccount(models, pid);
  const beforeOutstanding = roundInr(account.outstandingCommission);
  const beforeNet = roundInr(account.netEarnings);

  // CREDIT reduces partner's outstanding commission owed to platform (or adds to net earnings);
  // DEBIT increases partner's outstanding commission owed to platform (or deducts from net earnings).
  const afterOutstanding =
    adjType === 'CREDIT'
      ? roundInr(Math.max(0, beforeOutstanding - amt))
      : roundInr(beforeOutstanding + amt);
  const afterNet =
    adjType === 'CREDIT' ? roundInr(beforeNet + amt) : roundInr(beforeNet - amt);

  const adjustment = await models.FinancialAdjustment.create({
    adjustmentId: genId('adj'),
    idempotencyKey: idemKey,
    partnerId: pid,
    type: adjType,
    amount: amt,
    currency: 'INR',
    reason: cleanReason,
    reference: cleanRef,
    adminId: String(adminId),
    beforeOutstanding,
    afterOutstanding,
    beforeNetEarnings: beforeNet,
    afterNetEarnings: afterNet,
  });

  await models.PartnerFinancialAccount.updateOne(
    { partnerId: pid },
    {
      $set: {
        outstandingCommission: afterOutstanding,
        netEarnings: afterNet,
        lastReconciledAt: new Date(),
      },
      $inc: {
        totalAdjustments: adjType === 'CREDIT' ? amt : -amt,
      },
    }
  );

  await models.FinancialLedger.create({
    ledgerId: genId('led'),
    eventId: `adj_${adjustment.adjustmentId}`,
    partnerId: pid,
    adjustmentId: adjustment.adjustmentId,
    entryType: adjType === 'CREDIT' ? 'ADJUSTMENT_CREDIT' : 'ADJUSTMENT_DEBIT',
    direction: adjType,
    amount: amt,
    currency: 'INR',
    balanceBefore: beforeOutstanding,
    balanceAfter: afterOutstanding,
    description: `Admin ${adjType} adjustment: ${cleanReason}`,
    actorId: String(adminId),
    actorRole: 'admin',
    metadata: { beforeNetEarnings: beforeNet, afterNetEarnings: afterNet },
  });

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'ADMIN_FINANCIAL_ADJUSTMENT',
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: pid,
    amount: amt,
    beforeState: { outstandingCommission: beforeOutstanding, netEarnings: beforeNet },
    afterState: { outstandingCommission: afterOutstanding, netEarnings: afterNet },
    metadata: { adjustmentId: adjustment.adjustmentId, type: adjType, reason: cleanReason },
  });

  return adjustment;
}

// ── Manual Admin UPI Settings, Direct Payments, Waivers & Restrictions ──

function formatPublicUpiSettings(doc) {
  if (!doc) {
    return {
      upiId: '',
      payeeName: '',
      paymentPhone: '',
      qrImageUrl: '',
      qrPublicId: '',
      instructions: 'Pay commission via GPay/UPI and submit your UTR reference for Admin verification.',
      paymentDeadlineDays: 7,
      gracePeriodDays: 3,
      isEnabled: false,
      configured: false,
      updatedAt: null,
    };
  }
  const enabled = doc.isEnabled !== false;
  return {
    upiId: doc.upiId || '',
    payeeName: doc.payeeName || '',
    paymentPhone: doc.paymentPhone || '',
    qrImageUrl: doc.qrImageUrl || '',
    qrPublicId: doc.qrPublicId || '',
    instructions: doc.instructions || '',
    paymentDeadlineDays: doc.paymentDeadlineDays ?? 7,
    gracePeriodDays: doc.gracePeriodDays ?? 3,
    isEnabled: enabled,
    configured: Boolean(doc.upiId && String(doc.upiId).trim()) && enabled,
    updatedAt: doc.updatedAt || null,
  };
}

async function getAdminUpiSettings() {
  const models = getModels();
  const doc = await models.AdminUpiSettings.findOne({ settingsId: 'default' }).lean();
  return formatPublicUpiSettings(doc);
}

async function getAdminUpiChangeHistory(limit = 50) {
  const models = getModels();
  const logs = await models.FinancialAuditLog.find({ action: 'ADMIN_UPI_SETTINGS_UPDATED' })
    .sort({ createdAt: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 50)))
    .lean();
  return logs.map(l => ({
    auditId: l.auditId,
    adminId: l.actorId,
    changedAt: l.createdAt,
    previousUpiId: l.beforeState?.upiId || '',
    newUpiId: l.afterState?.upiId || '',
    previousPayeeName: l.beforeState?.payeeName || '',
    newPayeeName: l.afterState?.payeeName || '',
    previousEnabled: l.beforeState?.isEnabled ?? null,
    newEnabled: l.afterState?.isEnabled ?? true,
    changeReason: l.afterState?.changeReason || '',
  }));
}

async function getPublicUpiSettingsForPartner() {
  return getAdminUpiSettings();
}

const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/;

async function updateAdminUpiSettings({
  upiId,
  payeeName,
  paymentPhone,
  qrImageUrl,
  qrImageData,
  removeQr = false,
  instructions,
  paymentDeadlineDays,
  gracePeriodDays,
  isEnabled = true,
  changeReason = '',
  adminId,
  qrUploader,
  qrDeleter,
} = {}) {
  const models = getModels();
  const cleanUpi = String(upiId || '').trim();
  const cleanPayee = String(payeeName || '').trim();
  if (!cleanUpi || !UPI_ID_REGEX.test(cleanUpi)) {
    const err = new Error('A valid Admin UPI ID (e.g., name@bank) is required.');
    err.status = 400;
    throw err;
  }
  if (!cleanPayee) {
    const err = new Error('Payee / business name is required.');
    err.status = 400;
    throw err;
  }

  const previous = await models.AdminUpiSettings.findOne({ settingsId: 'default' }).lean();

  let nextQrUrl = previous?.qrImageUrl || '';
  let nextQrPublicId = previous?.qrPublicId || '';
  let uploadedNewQr = false;

  if (removeQr) {
    nextQrUrl = '';
    nextQrPublicId = '';
  } else if (qrImageData) {
    const uploader = qrUploader || cloudinaryService.uploadAdminUpiQr;
    const uploadRes = await uploader(qrImageData, {
      folder: 'homestepin/upi-qr',
      public_id: `admin_upi_qr_${Date.now()}`,
    });
    if (!uploadRes || !uploadRes.secure_url || !uploadRes.public_id) {
      const err = new Error('Failed to upload QR code image to Cloudinary.');
      err.status = 502;
      throw err;
    }
    nextQrUrl = uploadRes.secure_url;
    nextQrPublicId = uploadRes.public_id;
    uploadedNewQr = true;
  } else if (qrImageUrl !== undefined) {
    nextQrUrl = String(qrImageUrl || '').trim();
    if (!nextQrUrl) nextQrPublicId = '';
  }

  const parsedDeadline = Number(paymentDeadlineDays);
  const deadline = Number.isFinite(parsedDeadline) && parsedDeadline >= 1
    ? Math.min(90, Math.max(1, parsedDeadline))
    : (previous?.paymentDeadlineDays ?? 7);
  const parsedGrace = Number(gracePeriodDays);
  const grace = Number.isFinite(parsedGrace) && parsedGrace >= 0
    ? Math.min(60, Math.max(0, parsedGrace))
    : (previous?.gracePeriodDays ?? 3);
  const enabledFlag = isEnabled !== false && isEnabled !== 'false';
  const cleanReason = String(changeReason || '').trim().slice(0, 300);

  const updated = await models.AdminUpiSettings.findOneAndUpdate(
    { settingsId: 'default' },
    {
      $set: {
        upiId: cleanUpi,
        payeeName: cleanPayee,
        paymentPhone: String(paymentPhone || '').trim(),
        qrImageUrl: nextQrUrl,
        qrPublicId: nextQrPublicId,
        instructions: String(instructions || '').trim() || 'Pay commission via GPay/UPI and submit your UTR reference for Admin verification.',
        paymentDeadlineDays: deadline,
        gracePeriodDays: grace,
        isEnabled: enabledFlag,
        changeReason: cleanReason,
        updatedBy: String(adminId || 'admin'),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  // Delete previous QR from Cloudinary ONLY after new QR upload & DB save succeed (or when removed)
  if (previous?.qrPublicId && (removeQr || (uploadedNewQr && previous.qrPublicId !== nextQrPublicId))) {
    const deleter = qrDeleter || cloudinaryService.deleteAdminUpiQr;
    await deleter(previous.qrPublicId).catch(() => {});
  }

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'ADMIN_UPI_SETTINGS_UPDATED',
    actorId: String(adminId || 'admin'),
    actorRole: 'admin',
    beforeState: previous
      ? {
          upiId: previous.upiId || '',
          payeeName: previous.payeeName || '',
          qrImageUrl: previous.qrImageUrl || '',
          isEnabled: previous.isEnabled !== false,
        }
      : { upiId: '', payeeName: '', qrImageUrl: '', isEnabled: false },
    afterState: {
      upiId: updated.upiId,
      payeeName: updated.payeeName,
      qrImageUrl: updated.qrImageUrl || '',
      qrPublicId: updated.qrPublicId || '',
      isEnabled: updated.isEnabled !== false,
      paymentDeadlineDays: updated.paymentDeadlineDays,
      gracePeriodDays: updated.gracePeriodDays,
      changeReason: cleanReason,
    },
  });

  return formatPublicUpiSettings(updated);
}

async function recordAdminCommissionPayment({
  partnerId,
  partnerName = '',
  amount,
  paymentMethod = 'UPI',
  utrReference,
  notes = '',
  settlementId = null,
  adminId,
  idempotencyKey = null,
} = {}) {
  const models = getModels();
  const pid = String(partnerId || '').trim();
  if (!pid) {
    const err = new Error('Partner ID is required.');
    err.status = 400;
    throw err;
  }

  const amtPaise = toPaise(amount);
  if (amtPaise <= 0) {
    const err = new Error('Received payment amount must be greater than zero.');
    err.status = 400;
    throw err;
  }
  const amt = fromPaise(amtPaise);

  const method = String(paymentMethod || 'UPI').toUpperCase();
  if (!['UPI', 'GPAY', 'BANK_TRANSFER'].includes(method)) {
    const err = new Error('Payment method must be UPI, GPAY, or BANK_TRANSFER.');
    err.status = 400;
    throw err;
  }

  const utr = String(utrReference || '').trim();
  if (!utr || utr.length < 4) {
    const err = new Error('A valid UTR / GPay transaction reference is required.');
    err.status = 400;
    throw err;
  }
  const utrNormalized = utr.toUpperCase();

  if (idempotencyKey) {
    const existingIdem = await models.PartnerAdminSettlement.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
    if (existingIdem) {
      const account = await getOrCreatePartnerAccount(models, pid, partnerName);
      return { settlement: existingIdem, account, idempotentReplay: true };
    }
  }

  const dupFilter = {
    utrReferenceNormalized: utrNormalized,
    status: 'APPROVED',
  };
  if (settlementId) {
    dupFilter.settlementId = { $ne: String(settlementId) };
  }
  const duplicateUtr = await models.PartnerAdminSettlement.findOne(dupFilter).lean();
  if (duplicateUtr) {
    const err = new Error(`UTR "${utr}" has already been confirmed for another payment (${duplicateUtr.settlementId}).`);
    err.status = 409;
    err.code = 'DUPLICATE_UTR';
    throw err;
  }

  const account = await getOrCreatePartnerAccount(models, pid, partnerName);
  const beforeOutstandingPaise = toPaise(account.outstandingCommission);
  if (amtPaise > beforeOutstandingPaise + 1) {
    const err = new Error(`Received amount (₹${amt}) exceeds partner outstanding commission (₹${fromPaise(beforeOutstandingPaise)}).`);
    err.status = 400;
    throw err;
  }

  let settlementDoc;
  let wasPendingClaim = false;
  if (settlementId) {
    settlementDoc = await models.PartnerAdminSettlement.findOneAndUpdate(
      {
        settlementId: String(settlementId),
        partnerId: pid,
        status: { $in: ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] },
      },
      {
        $set: {
          status: 'APPROVED',
          verifiedAmount: amt,
          utrReference: utr,
          utrReferenceNormalized: utrNormalized,
          adminNote: String(notes || '').trim() || null,
          reviewedBy: String(adminId),
          reviewedAt: new Date(),
        },
      },
      { new: true }
    );
    if (!settlementDoc) {
      const existing = await models.PartnerAdminSettlement.findOne({ settlementId: String(settlementId) }).lean();
      if (!existing) {
        const err = new Error('Partner payment claim not found.');
        err.status = 404;
        throw err;
      }
      const err = new Error(`Payment claim has already been ${existing.status.toLowerCase()}. Duplicate confirmation prevented.`);
      err.status = 409;
      err.code = 'DUPLICATE_SETTLEMENT_REVIEW';
      throw err;
    }
    wasPendingClaim = true;
  } else {
    settlementDoc = await models.PartnerAdminSettlement.create({
      settlementId: genId('settle'),
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      partnerId: pid,
      amount: amt,
      verifiedAmount: amt,
      currency: 'INR',
      paymentMethod: method,
      utrReference: utr,
      utrReferenceNormalized: utrNormalized,
      notes: String(notes || '').trim(),
      adminNote: String(notes || '').trim() || null,
      claimType: 'ADMIN_RECORDED',
      status: 'APPROVED',
      submittedAt: new Date(),
      reviewedBy: String(adminId),
      reviewedAt: new Date(),
    });
  }

  const afterOutstandingPaise = Math.max(0, beforeOutstandingPaise - amtPaise);
  const beforeOutstanding = fromPaise(beforeOutstandingPaise);
  const afterOutstanding = fromPaise(afterOutstandingPaise);

  const setFields = {
    outstandingCommission: afterOutstanding,
    overdueCommission: afterOutstanding <= 0 ? 0 : Math.min(fromPaise(toPaise(account.overdueCommission)), afterOutstanding),
    lastPaymentAt: new Date(),
    lastReconciledAt: new Date(),
  };
  if (afterOutstanding <= 0 && account.restrictionStatus === 'COMMISSION_PAYMENT_HOLD') {
    setFields.restrictionStatus = 'ACTIVE';
    setFields.restrictionReason = null;
    setFields.restrictedAt = null;
  }

  const incFields = {
    commissionPaid: amt,
    totalSettlements: amt,
  };
  if (wasPendingClaim) {
    incFields.pendingSettlementsCount = -1;
  }

  await models.PartnerFinancialAccount.updateOne(
    { partnerId: pid },
    { $inc: incFields, $set: setFields }
  );

  await models.FinancialLedger.create({
    ledgerId: genId('led'),
    eventId: `upi_rec_${settlementDoc.settlementId}`,
    partnerId: pid,
    settlementId: settlementDoc.settlementId,
    entryType: 'COMMISSION_PAYMENT_UPI',
    direction: 'CREDIT',
    amount: amt,
    currency: 'INR',
    balanceBefore: beforeOutstanding,
    balanceAfter: afterOutstanding,
    description: `Admin confirmed ${method} commission payment received (UTR: ${utr})`,
    actorId: String(adminId),
    actorRole: 'admin',
    metadata: {
      utrReference: utr,
      paymentMethod: method,
      claimType: settlementDoc.claimType,
      notes: String(notes || '').trim(),
    },
  });

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'ADMIN_COMMISSION_PAYMENT_RECORDED',
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: pid,
    settlementId: settlementDoc.settlementId,
    amount: amt,
    beforeState: { outstandingCommission: beforeOutstanding },
    afterState: { outstandingCommission: afterOutstanding, utrReference: utr },
  });

  const updatedAccount = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  return {
    settlement: settlementDoc.toObject ? settlementDoc.toObject() : settlementDoc,
    account: updatedAccount,
    idempotentReplay: false,
  };
}

async function requestSettlementInfo({ settlementId, message, adminId }) {
  const models = getModels();
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg || cleanMsg.length < 4) {
    const err = new Error('Please specify what additional information is required.');
    err.status = 400;
    throw err;
  }

  const updated = await models.PartnerAdminSettlement.findOneAndUpdate(
    { settlementId: String(settlementId), status: { $in: ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'] } },
    {
      $set: {
        status: 'INFO_REQUESTED',
        infoRequestMessage: cleanMsg,
        reviewedBy: String(adminId),
        reviewedAt: new Date(),
      },
    },
    { new: true }
  ).lean();

  if (!updated) {
    const err = new Error('Pending payment claim not found.');
    err.status = 404;
    throw err;
  }

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'SETTLEMENT_INFO_REQUESTED',
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: updated.partnerId,
    settlementId: updated.settlementId,
    amount: roundInr(updated.amount),
    afterState: { status: 'INFO_REQUESTED', infoRequestMessage: cleanMsg },
  });

  return updated;
}

async function createCommissionWaiverOrAdjustment({ partnerId, type, amount, reason, reference, adminId, idempotencyKey }) {
  const models = getModels();
  const pid = String(partnerId || '').trim();
  const adjType = String(type || '').toUpperCase();
  const cleanRef = reference ? String(reference).trim() : null;
  if (!['CREDIT', 'DEBIT', 'WAIVER', 'CORRECTION', 'MANUAL_ADD', 'MANUAL_SUBTRACT'].includes(adjType)) {
    const err = new Error('Type must be CREDIT, DEBIT, WAIVER, CORRECTION, MANUAL_ADD, or MANUAL_SUBTRACT.');
    err.status = 400;
    throw err;
  }

  const amtPaise = toPaise(amount);
  if (amtPaise <= 0) {
    const err = new Error('Amount must be greater than zero.');
    err.status = 400;
    throw err;
  }
  const amt = fromPaise(amtPaise);

  const cleanReason = String(reason || '').trim();
  if (!cleanReason || cleanReason.length < 4) {
    const err = new Error('A mandatory reason (at least 4 characters) is required.');
    err.status = 400;
    throw err;
  }

  if (idempotencyKey) {
    const existing = await models.FinancialAdjustment.findOne({ idempotencyKey: String(idempotencyKey) }).lean();
    if (existing) return existing;
  }

  const rawAccount = await getOrCreatePartnerAccount(models, pid);
  const { enrichedAccounts } = await computeAuthoritativePartnerLedgers(models, [rawAccount]);
  const account = enrichedAccounts[0] || rawAccount;
  const beforeOutPaise = toPaise(account.outstandingCommission);
  const beforeNetPaise = toPaise(account.netEarnings);
  const beforeOut = fromPaise(beforeOutPaise);
  const beforeNet = fromPaise(beforeNetPaise);

  if (adjType === 'MANUAL_SUBTRACT' && amtPaise > beforeOutPaise) {
    const err = new Error(
      `Subtract amount (₹${amt}) exceeds partner outstanding commission (₹${beforeOut}).`
    );
    err.status = 400;
    err.code = 'AMOUNT_EXCEEDS_OUTSTANDING';
    throw err;
  }

  // CREDIT, WAIVER, CORRECTION, and MANUAL_SUBTRACT reduce outstanding commission;
  // DEBIT and MANUAL_ADD increase outstanding commission.
  const reducesOutstanding =
    adjType === 'CREDIT' ||
    adjType === 'WAIVER' ||
    adjType === 'CORRECTION' ||
    adjType === 'MANUAL_SUBTRACT';
  const afterOutPaise = reducesOutstanding
    ? Math.max(0, beforeOutPaise - amtPaise)
    : beforeOutPaise + amtPaise;
  const afterNetPaise = adjType === 'CREDIT'
    ? beforeNetPaise + amtPaise
    : adjType === 'DEBIT'
      ? Math.max(0, beforeNetPaise - amtPaise)
      : beforeNetPaise;

  const afterOut = fromPaise(afterOutPaise);
  const afterNet = fromPaise(afterNetPaise);

  const adjustment = await models.FinancialAdjustment.create({
    adjustmentId: genId('adj'),
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : genId('adj_idem'),
    partnerId: pid,
    type: adjType,
    amount: amt,
    currency: 'INR',
    reason: cleanReason,
    reference: cleanRef,
    adminId: String(adminId),
    beforeOutstanding: beforeOut,
    afterOutstanding: afterOut,
    beforeNetEarnings: beforeNet,
    afterNetEarnings: afterNet,
  });

  const incOps = {};
  if (adjType === 'WAIVER') incOps.totalCommissionWaived = amt;
  if (adjType === 'CREDIT') incOps.totalManualCredits = amt;
  if (adjType === 'DEBIT') incOps.totalManualDebits = amt;
  incOps.totalAdjustments = reducesOutstanding ? -amt : amt;

  const setOps = {
    outstandingCommission: afterOut,
    netEarnings: afterNet,
    lastReconciledAt: new Date(),
  };
  if (afterOut <= 0 && account.restrictionStatus === 'COMMISSION_PAYMENT_HOLD') {
    setOps.restrictionStatus = 'ACTIVE';
    setOps.restrictionReason = null;
    setOps.restrictedAt = null;
  }

  await models.PartnerFinancialAccount.updateOne({ partnerId: pid }, { $inc: incOps, $set: setOps });

  const entryType =
    adjType === 'MANUAL_ADD'
      ? 'MANUAL_ADD'
      : adjType === 'MANUAL_SUBTRACT'
        ? 'MANUAL_SUBTRACT'
        : adjType === 'WAIVER'
          ? 'COMMISSION_WAIVER'
          : adjType === 'CORRECTION'
            ? 'COMMISSION_CORRECTION'
            : adjType === 'CREDIT'
              ? 'ADJUSTMENT_CREDIT'
              : 'ADJUSTMENT_DEBIT';

  await models.FinancialLedger.create({
    ledgerId: genId('led'),
    eventId: `adj_${adjustment.adjustmentId}`,
    partnerId: pid,
    adjustmentId: adjustment.adjustmentId,
    entryType,
    direction: reducesOutstanding ? 'CREDIT' : 'DEBIT',
    amount: amt,
    currency: 'INR',
    balanceBefore: beforeOut,
    balanceAfter: afterOut,
    description: `Admin ${adjType}: ${cleanReason}${cleanRef ? ` (Ref: ${cleanRef})` : ''}`,
    actorId: String(adminId),
    actorRole: 'admin',
    metadata: { beforeNetEarnings: beforeNet, afterNetEarnings: afterNet, type: adjType, reference: cleanRef },
  });

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: `ADMIN_${adjType}`,
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: pid,
    amount: amt,
    beforeState: { outstandingCommission: beforeOut, netEarnings: beforeNet },
    afterState: { outstandingCommission: afterOut, netEarnings: afterNet },
    metadata: { adjustmentId: adjustment.adjustmentId, reason: cleanReason, reference: cleanRef },
  });

  return adjustment;
}

async function updatePartnerRestriction({ partnerId, action, reason, adminId }) {
  const models = getModels();
  const pid = String(partnerId || '').trim();
  const act = String(action || '').toUpperCase();
  if (!['HOLD', 'OVERRIDE_RELEASE'].includes(act)) {
    const err = new Error('Restriction action must be HOLD or OVERRIDE_RELEASE.');
    err.status = 400;
    throw err;
  }
  const cleanReason = String(reason || '').trim();
  if (!cleanReason || cleanReason.length < 4) {
    const err = new Error('A mandatory reason is required for partner restriction changes.');
    err.status = 400;
    throw err;
  }

  const account = await getOrCreatePartnerAccount(models, pid);
  const beforeStatus = account.restrictionStatus || 'ACTIVE';
  const nextStatus = act === 'HOLD' ? 'COMMISSION_PAYMENT_HOLD' : 'ACTIVE';

  const setFields =
    act === 'HOLD'
      ? {
          restrictionStatus: 'COMMISSION_PAYMENT_HOLD',
          restrictionReason: cleanReason,
          restrictedAt: new Date(),
        }
      : {
          restrictionStatus: 'ACTIVE',
          restrictionReason: null,
          restrictedAt: null,
          restrictionOverriddenBy: String(adminId),
          restrictionOverriddenAt: new Date(),
          restrictionOverrideReason: cleanReason,
        };

  const updated = await models.PartnerFinancialAccount.findOneAndUpdate(
    { partnerId: pid },
    { $set: setFields },
    { new: true }
  ).lean();

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: act === 'HOLD' ? 'PARTNER_COMMISSION_HOLD_APPLIED' : 'PARTNER_COMMISSION_HOLD_OVERRIDDEN',
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: pid,
    beforeState: { restrictionStatus: beforeStatus },
    afterState: { restrictionStatus: nextStatus, reason: cleanReason },
  });

  return updated;
}

async function evaluateOverdueCommissionHolds() {
  const models = getModels();
  const settings = await models.AdminUpiSettings.findOne({ settingsId: 'default' }).lean();
  const deadlineDays = settings?.paymentDeadlineDays ?? 7;
  const graceDays = settings?.gracePeriodDays ?? 3;
  const cutoffMs = (deadlineDays + graceDays) * 24 * 60 * 60 * 1000;
  const cutoffDate = new Date(Date.now() - cutoffMs);

  const accounts = await models.PartnerFinancialAccount.find({
    outstandingCommission: { $gt: 0 },
  }).lean();

  let heldCount = 0;
  for (const acc of accounts) {
    const oldestEarning = await models.PartnerEarning.findOne({
      partnerId: acc.partnerId,
      status: 'EARNED',
      earnedAt: { $lte: cutoffDate },
    })
      .sort({ earnedAt: 1 })
      .lean();

    if (!oldestEarning) continue;

    // Respect recent admin override (if overridden within the grace window)
    if (acc.restrictionOverriddenAt && new Date(acc.restrictionOverriddenAt) > cutoffDate) {
      continue;
    }

    const reason = `Commission overdue beyond ${deadlineDays}d deadline + ${graceDays}d grace period (₹${roundInr(acc.outstandingCommission)} due).`;
    await models.PartnerFinancialAccount.updateOne(
      { partnerId: acc.partnerId },
      {
        $set: {
          overdueCommission: roundInr(acc.outstandingCommission),
          oldestUnpaidCommissionAt: oldestEarning.earnedAt,
          restrictionStatus: 'COMMISSION_PAYMENT_HOLD',
          restrictionReason: reason,
          restrictedAt: acc.restrictedAt || new Date(),
        },
      }
    );
    heldCount++;
  }

  return { evaluatedAccounts: accounts.length, heldCount, cutoffDate };
}

async function getPartnerRestrictionState(partnerId) {
  const models = getModels();
  const acc = await models.PartnerFinancialAccount.findOne({ partnerId: String(partnerId) })
    .select('restrictionStatus restrictionReason outstandingCommission overdueCommission')
    .lean();
  if (!acc) return { restrictionStatus: 'ACTIVE', restrictionReason: null, outstandingCommission: 0 };
  return {
    restrictionStatus: acc.restrictionStatus || 'ACTIVE',
    restrictionReason: acc.restrictionReason || null,
    outstandingCommission: roundInr(acc.outstandingCommission),
    overdueCommission: roundInr(acc.overdueCommission),
  };
}

async function submitCommissionDispute(partnerId, { reason, settlementId = null }) {
  const models = getModels();
  const pid = String(partnerId || '').trim();
  const cleanReason = String(reason || '').trim();
  if (!cleanReason || cleanReason.length < 4) {
    const err = new Error('Please describe your payment dispute.');
    err.status = 400;
    throw err;
  }

  const audit = await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'PARTNER_COMMISSION_DISPUTE_SUBMITTED',
    actorId: pid,
    actorRole: 'worker',
    partnerId: pid,
    settlementId: settlementId ? String(settlementId) : null,
    afterState: { reason: cleanReason },
  });

  return audit;
}

async function getAdminCommissionPaymentsOverview({ search = '', status = 'ALL' } = {}) {
  const models = getModels();
  const settlementFilter = {};
  if (status && status !== 'ALL') {
    settlementFilter.status = String(status).toUpperCase();
  }
  if (search && String(search).trim()) {
    const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(escaped, 'i');
    settlementFilter.$or = [
      { partnerId: rx },
      { settlementId: rx },
      { utrReference: rx },
      { notes: rx },
    ];
  }

  const [rawAccounts, settlements, historicalRazorpayPayments, upiSettings] = await Promise.all([
    models.PartnerFinancialAccount.find({}).sort({ outstandingCommission: -1 }).lean(),
    models.PartnerAdminSettlement.find(settlementFilter).sort({ submittedAt: -1 }).limit(100).lean(),
    models.PartnerCommissionPayment.find({}).sort({ createdAt: -1 }).limit(50).lean(),
    getAdminUpiSettings(),
  ]);

  const { enrichedAccounts: accounts } = await computeAuthoritativePartnerLedgers(models, rawAccounts);
  const nameMap = new Map(accounts.map(a => [String(a.partnerId), a.partnerName || '']));
  const enrichedSettlements = settlements.map(s => ({
    ...s,
    partnerName: s.partnerName || nameMap.get(String(s.partnerId)) || '',
  }));

  return {
    accounts,
    settlements: enrichedSettlements,
    historicalRazorpayPayments,
    upiSettings,
  };
}

async function getPartnerCommissionPaymentsAndHistory(partnerId, { page = 1, limit = 20 } = {}) {
  const models = getModels();
  const pid = String(partnerId);
  const pg = Math.max(1, Number(page) || 1);
  const lim = Math.min(50, Math.max(1, Number(limit) || 20));
  const skip = (pg - 1) * lim;

  const [settlements, total, historicalRazorpayPayments] = await Promise.all([
    models.PartnerAdminSettlement.find({ partnerId: pid })
      .sort({ submittedAt: -1 })
      .skip(skip)
      .limit(lim)
      .lean(),
    models.PartnerAdminSettlement.countDocuments({ partnerId: pid }),
    models.PartnerCommissionPayment.find({ partnerId: pid }).sort({ createdAt: -1 }).limit(25).lean(),
  ]);

  return {
    payments: settlements,
    historicalRazorpayPayments,
    total,
    page: pg,
    limit: lim,
    totalPages: Math.max(1, Math.ceil(total / lim)),
  };
}

async function addSettlementComment({
  settlementId,
  authorId,
  authorRole,
  authorName = '',
  message,
  attachmentUrl = null,
  requestMoreInfo = false,
} = {}) {
  const models = getModels();
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg || cleanMsg.length < 3) {
    const err = new Error('Comment message must be at least 3 characters.');
    err.status = 400;
    throw err;
  }

  const settlement = await models.PartnerAdminSettlement.findOne({ settlementId: String(settlementId) });
  if (!settlement) {
    const err = new Error('Commission payment claim not found.');
    err.status = 404;
    throw err;
  }

  if (authorRole === 'worker' && String(settlement.partnerId) !== String(authorId)) {
    const err = new Error('You are not authorized to comment on this payment claim.');
    err.status = 403;
    throw err;
  }

  const cleanAttach = attachmentUrl ? String(attachmentUrl).trim() : null;
  const comment = {
    commentId: genId('cmt'),
    authorId: String(authorId),
    authorRole: authorRole === 'admin' ? 'admin' : 'worker',
    authorName: String(authorName || '').trim() || (authorRole === 'admin' ? 'Admin' : 'Partner'),
    message: cleanMsg.slice(0, 1000),
    attachmentUrl: cleanAttach,
    createdAt: new Date(),
  };

  if (!Array.isArray(settlement.comments)) settlement.comments = [];
  settlement.comments.push(comment);
  if (cleanAttach && !settlement.paymentProofUrl) {
    settlement.paymentProofUrl = cleanAttach;
  }
  if (authorRole === 'admin' && requestMoreInfo && ['PENDING', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'].includes(settlement.status)) {
    settlement.status = 'MORE_INFO_REQUIRED';
    settlement.infoRequestMessage = cleanMsg.slice(0, 500);
    settlement.reviewedBy = String(authorId);
    settlement.reviewedAt = new Date();
  }
  await settlement.save();

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'SETTLEMENT_COMMENT_ADDED',
    actorId: String(authorId),
    actorRole: comment.authorRole,
    partnerId: settlement.partnerId,
    settlementId: settlement.settlementId,
    amount: roundInr(settlement.amount),
    afterState: { commentId: comment.commentId, status: settlement.status },
  });

  return {
    settlement: settlement.toObject ? settlement.toObject() : settlement,
    comment,
  };
}

async function getSettlementComments({ settlementId, requesterId, requesterRole } = {}) {
  const models = getModels();
  const settlement = await models.PartnerAdminSettlement.findOne({ settlementId: String(settlementId) }).lean();
  if (!settlement) {
    const err = new Error('Commission payment claim not found.');
    err.status = 404;
    throw err;
  }
  if (requesterRole !== 'admin' && String(settlement.partnerId) !== String(requesterId)) {
    const err = new Error('You are not authorized to view comments on this payment claim.');
    err.status = 403;
    throw err;
  }
  const comments = Array.isArray(settlement.comments)
    ? [...settlement.comments].sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime())
    : [];
  return { settlement, comments };
}

/**
 * Permanently delete a Cloudinary payment proof screenshot while preserving all financial records,
 * payment status, UTR, timestamps, and commission/COD ledger entries.
 */
async function deleteSettlementProof(settlementId, { adminId, partnerId, proofDeleter } = {}) {
  const models = getModels();
  const sid = String(settlementId || '').trim();
  if (!sid) {
    const err = new Error('Settlement ID is required.');
    err.status = 400;
    throw err;
  }
  if (!adminId) {
    const err = new Error('Admin ID is required.');
    err.status = 403;
    throw err;
  }

  const existing = await models.PartnerAdminSettlement.findOne({ settlementId: sid }).lean();
  if (!existing) {
    const err = new Error('Payment settlement record not found.');
    err.status = 404;
    throw err;
  }
  if (partnerId && String(existing.partnerId) !== String(partnerId)) {
    const err = new Error('Payment proof does not belong to the selected partner.');
    err.status = 403;
    throw err;
  }
  if (existing.proofStorageStatus === 'DELETED' || existing.proofStorageStatus === 'SCREENSHOT_DELETED') {
    return { ...existing, alreadyDeleted: true };
  }
  const settStatus = String(existing.status || '').toUpperCase();
  if (!['APPROVED', 'CONFIRMED', 'REJECTED'].includes(settStatus)) {
    const err = new Error('Cannot delete screenshot while payment claim is still pending review.');
    err.status = 400;
    err.code = 'CANNOT_DELETE_PENDING_PROOF';
    throw err;
  }

  const publicId = String(existing.cloudinaryPublicId || '').trim();
  if (!publicId || !publicId.startsWith('homestepin/payment-proofs/')) {
    const err = new Error('No valid Cloudinary payment proof asset is stored for this record.');
    err.status = 400;
    err.code = 'NO_CLOUDINARY_PROOF';
    throw err;
  }

  const deleter = proofDeleter || cloudinaryService.deletePaymentProof;
  try {
    await deleter(publicId, existing.cloudinaryResourceType || 'image');
  } catch (delErr) {
    await models.PartnerAdminSettlement.updateOne(
      { settlementId: sid },
      {
        $set: {
          proofStorageStatus: 'DELETE_FAILED',
          proofDeleteError: delErr.message || 'Failed to delete screenshot from Cloudinary.',
        },
      }
    );
    await models.FinancialAuditLog.create({
      auditId: genId('faud'),
      action: 'PROOF_DELETE_FAILED',
      actorId: String(adminId),
      actorRole: 'admin',
      partnerId: existing.partnerId,
      settlementId: existing.settlementId,
      amount: Number(existing.verifiedAmount || existing.amount || 0),
      beforeState: { proofStorageStatus: existing.proofStorageStatus, cloudinaryPublicId: publicId },
      afterState: { proofStorageStatus: 'DELETE_FAILED', error: delErr.message },
    });
    throw delErr;
  }

  const deletedAt = new Date();
  const updated = await models.PartnerAdminSettlement.findOneAndUpdate(
    { settlementId: sid },
    {
      $set: {
        proofStorageStatus: 'SCREENSHOT_DELETED',
        proofDeletedAt: deletedAt,
        proofDeletedBy: String(adminId),
        proofDeleteError: null,
        paymentProofUrl: null,
        cloudinaryPublicId: null,
      },
    },
    { new: true }
  ).lean();

  await models.FinancialAuditLog.create({
    auditId: genId('faud'),
    action: 'PROOF_DELETED_BY_ADMIN',
    actorId: String(adminId),
    actorRole: 'admin',
    partnerId: existing.partnerId,
    settlementId: existing.settlementId,
    amount: Number(existing.verifiedAmount || existing.amount || 0),
    beforeState: {
      proofStorageStatus: existing.proofStorageStatus || 'CLOUDINARY_STORED',
      cloudinaryPublicId: publicId,
      status: existing.status,
    },
    afterState: {
      proofStorageStatus: 'SCREENSHOT_DELETED',
      deletedCloudinaryPublicId: publicId,
      proofDeletedAt: deletedAt.toISOString(),
      proofDeletedBy: String(adminId),
      status: existing.status,
      financialHistoryPreserved: true,
    },
  });

  return updated;
}

module.exports = {
  roundInr,
  toPaise,
  fromPaise,
  getIstDateBoundaries,
  getPartnerPeriodEarnings,
  getActiveCommissionConfig,
  setCommissionConfig,
  enqueueCodCollectionEvent,
  processFinanceOutbox,
  reconcileFinanceDatabase,
  getPartnerFinancialSummary,
  getPartnerFinancialHistory,
  submitPartnerSettlement,
  getAdminFinanceOverview,
  getAdminPartnerAccount,
  reviewSettlement,
  deleteSettlementProof,
  createAdminAdjustment,
  getAdminUpiSettings,
  getAdminUpiChangeHistory,
  getPublicUpiSettingsForPartner,
  updateAdminUpiSettings,
  recordAdminCommissionPayment,
  requestSettlementInfo,
  addSettlementComment,
  getSettlementComments,
  createCommissionWaiverOrAdjustment,
  updatePartnerRestriction,
  evaluateOverdueCommissionHolds,
  getPartnerRestrictionState,
  submitCommissionDispute,
  getAdminCommissionPaymentsOverview,
  getPartnerCommissionPaymentsAndHistory,
};
