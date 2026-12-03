const mongoose = require('mongoose');
const { supportSettingSchema } = require('./SupportSetting');
const { supportConversationSchema } = require('./SupportConversation');
const { supportMessageSchema } = require('./SupportMessage');

function getFinanceModels(conn) {
  if (!conn) {
    throw new Error('Finance MongoDB connection is not initialized.');
  }

  if (conn.models && conn.models.PartnerFinancialAccount) {
    return {
      PartnerFinancialAccount: conn.models.PartnerFinancialAccount,
      PartnerEarning: conn.models.PartnerEarning,
      CODCollection: conn.models.CODCollection,
      PlatformCommission: conn.models.PlatformCommission,
      PartnerAdminSettlement: conn.models.PartnerAdminSettlement,
      FinancialAdjustment: conn.models.FinancialAdjustment,
      FinancialLedger: conn.models.FinancialLedger,
      FinancialAuditLog: conn.models.FinancialAuditLog,
      PartnerCommissionPayment: conn.models.PartnerCommissionPayment,
      CommissionWebhookEvent: conn.models.CommissionWebhookEvent,
      AdminUpiSettings: conn.models.AdminUpiSettings,
      SupportSetting: conn.models.SupportSetting || conn.model('SupportSetting', supportSettingSchema),
      SupportConversation: conn.models.SupportConversation || conn.model('SupportConversation', supportConversationSchema),
      SupportMessage: conn.models.SupportMessage || conn.model('SupportMessage', supportMessageSchema),
    };
  }

  const partnerFinancialAccountSchema = new mongoose.Schema(
    {
      partnerId: { type: String, required: true, unique: true, index: true },
      partnerName: { type: String, default: '' },
      currency: { type: String, default: 'INR' },
      totalCodCollected: { type: Number, default: 0 },
      grossEarnings: { type: Number, default: 0 },
      netEarnings: { type: Number, default: 0 },
      totalCommissionPayable: { type: Number, default: 0 },
      commissionPaid: { type: Number, default: 0 },
      outstandingCommission: { type: Number, default: 0 },
      totalAdjustments: { type: Number, default: 0 },
      totalSettlements: { type: Number, default: 0 },
      pendingSettlementsCount: { type: Number, default: 0 },
      completedCodBookingsCount: { type: Number, default: 0 },
      totalCommissionWaived: { type: Number, default: 0 },
      totalManualCredits: { type: Number, default: 0 },
      totalManualDebits: { type: Number, default: 0 },
      overdueCommission: { type: Number, default: 0 },
      oldestUnpaidCommissionAt: { type: Date, default: null },
      restrictionStatus: {
        type: String,
        enum: ['ACTIVE', 'COMMISSION_PAYMENT_HOLD'],
        default: 'ACTIVE',
        index: true,
      },
      restrictionReason: { type: String, default: null },
      restrictedAt: { type: Date, default: null },
      restrictionOverriddenBy: { type: String, default: null },
      restrictionOverriddenAt: { type: Date, default: null },
      restrictionOverrideReason: { type: String, default: null },
      lastPaymentAt: { type: Date, default: null },
      lastReconciledAt: { type: Date, default: null },
    },
    { timestamps: true }
  );

  const partnerEarningSchema = new mongoose.Schema(
    {
      earningId: { type: String, required: true, unique: true, index: true },
      eventId: { type: String, required: true, unique: true, index: true },
      bookingId: { type: String, required: true, unique: true, index: true },
      partnerId: { type: String, required: true, index: true },
      customerId: { type: String, default: null },
      service: { type: String, default: 'Home Service' },
      grossAmount: { type: Number, required: true },
      commissionRatePercent: { type: Number, required: true },
      commissionAmount: { type: Number, required: true },
      netAmount: { type: Number, required: true },
      currency: { type: String, default: 'INR' },
      status: { type: String, enum: ['EARNED', 'REVERSED'], default: 'EARNED', index: true },
      earnedAt: { type: Date, default: Date.now, index: true },
    },
    { timestamps: true }
  );

  const codCollectionSchema = new mongoose.Schema(
    {
      collectionId: { type: String, required: true, unique: true, index: true },
      eventId: { type: String, required: true, unique: true, index: true },
      bookingId: { type: String, required: true, unique: true, index: true },
      partnerId: { type: String, required: true, index: true },
      customerId: { type: String, default: null },
      amount: { type: Number, required: true },
      currency: { type: String, default: 'INR' },
      collectedBy: { type: String, required: true },
      collectedAt: { type: Date, required: true, index: true },
      status: { type: String, enum: ['COLLECTED', 'REVERSED'], default: 'COLLECTED', index: true },
    },
    { timestamps: true }
  );

  const platformCommissionSchema = new mongoose.Schema(
    {
      commissionId: { type: String, required: true, unique: true, index: true },
      ratePercent: { type: Number, required: true, min: 0, max: 100 },
      effectiveFrom: { type: Date, required: true, index: true },
      isActive: { type: Boolean, default: true, index: true },
      updatedBy: { type: String, required: true },
      reason: { type: String, default: 'Platform commission policy' },
    },
    { timestamps: true }
  );

  const partnerAdminSettlementSchema = new mongoose.Schema(
    {
      settlementId: { type: String, required: true, unique: true, index: true },
      idempotencyKey: { type: String, unique: true, sparse: true, index: true },
      partnerId: { type: String, required: true, index: true },
      amount: { type: Number, required: true, min: 0.01 },
      currency: { type: String, default: 'INR' },
      paymentMethod: { type: String, enum: ['UPI', 'GPAY', 'BANK_TRANSFER'], required: true },
      utrReference: { type: String, default: '' },
      utrReferenceNormalized: { type: String, index: true, default: null },
      destinationUpiId: { type: String, default: null },
      destinationPayeeName: { type: String, default: null },
      paymentProofUrl: { type: String, default: null },
      cloudinaryPublicId: { type: String, default: null },
      cloudinaryAssetId: { type: String, default: null },
      cloudinaryFolder: { type: String, default: null },
      cloudinaryResourceType: { type: String, default: null },
      cloudinaryUploadedAt: { type: Date, default: null },
      proofStorageStatus: {
        type: String,
        enum: ['TEMPORARY', 'UPLOADING', 'CLOUDINARY_STORED', 'DELETED', 'SCREENSHOT_DELETED', 'UPLOAD_FAILED', 'DELETE_FAILED'],
        default: 'TEMPORARY',
        index: true,
      },
      proofUploadError: { type: String, default: null },
      proofDeletedAt: { type: Date, default: null },
      proofDeletedBy: { type: String, default: null },
      proofDeleteError: { type: String, default: null },
      previousTempProofUrl: { type: String, default: null },
      tempProofCleanupStatus: {
        type: String,
        enum: ['NONE', 'PENDING', 'CLEANED', 'FAILED'],
        default: 'NONE',
      },
      tempProofCleanupError: { type: String, default: null },
      paymentDate: { type: Date, default: Date.now },
      notes: { type: String, default: '' },
      claimType: { type: String, enum: ['PARTNER_CLAIM', 'ADMIN_RECORDED'], default: 'PARTNER_CLAIM' },
      verifiedAmount: { type: Number, default: null },
      adminNote: { type: String, default: null },
      infoRequestMessage: { type: String, default: null },
      status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'INFO_REQUESTED', 'MORE_INFO_REQUIRED'], default: 'PENDING', index: true },
      submittedAt: { type: Date, default: Date.now, index: true },
      reviewedBy: { type: String, default: null },
      reviewedAt: { type: Date, default: null },
      rejectionReason: { type: String, default: null },
      comments: [
        {
          commentId: { type: String, required: true },
          authorId: { type: String, required: true },
          authorRole: { type: String, enum: ['worker', 'admin'], required: true },
          authorName: { type: String, default: '' },
          message: { type: String, required: true },
          attachmentUrl: { type: String, default: null },
          createdAt: { type: Date, default: Date.now },
        },
      ],
    },
    { timestamps: true }
  );

  const financialAdjustmentSchema = new mongoose.Schema(
    {
      adjustmentId: { type: String, required: true, unique: true, index: true },
      idempotencyKey: { type: String, required: true, unique: true, index: true },
      partnerId: { type: String, required: true, index: true },
      type: {
        type: String,
        enum: ['CREDIT', 'DEBIT', 'WAIVER', 'CORRECTION', 'MANUAL_ADD', 'MANUAL_SUBTRACT'],
        required: true,
      },
      amount: { type: Number, required: true, min: 0.01 },
      currency: { type: String, default: 'INR' },
      reason: { type: String, required: true },
      reference: { type: String, default: null },
      adminId: { type: String, required: true },
      beforeOutstanding: { type: Number, required: true },
      afterOutstanding: { type: Number, required: true },
      beforeNetEarnings: { type: Number, required: true },
      afterNetEarnings: { type: Number, required: true },
    },
    { timestamps: true }
  );

  const financialLedgerSchema = new mongoose.Schema(
    {
      ledgerId: { type: String, required: true, unique: true, index: true },
      eventId: { type: String, required: true, unique: true, index: true },
      partnerId: { type: String, required: true, index: true },
      bookingId: { type: String, default: null, index: true },
      settlementId: { type: String, default: null, index: true },
      adjustmentId: { type: String, default: null, index: true },
      entryType: {
        type: String,
        enum: [
          'COD_COLLECTED',
          'COMMISSION_ACCRUED',
          'PARTNER_NET_EARNING',
          'SETTLEMENT_APPROVED',
          'COMMISSION_PAYMENT_UPI',
          'COMMISSION_PAYMENT_RAZORPAY',
          'COMMISSION_WAIVER',
          'COMMISSION_CORRECTION',
          'COMMISSION_CLAIM_SUBMITTED',
          'COMMISSION_CLAIM_REJECTED',
          'ADJUSTMENT_CREDIT',
          'ADJUSTMENT_DEBIT',
          'MANUAL_ADD',
          'MANUAL_SUBTRACT',
          'REVERSAL',
          'REFUND',
        ],
        required: true,
        index: true,
      },
      direction: { type: String, enum: ['CREDIT', 'DEBIT'], required: true },
      amount: { type: Number, required: true },
      currency: { type: String, default: 'INR' },
      balanceBefore: { type: Number, required: true },
      balanceAfter: { type: Number, required: true },
      description: { type: String, required: true },
      actorId: { type: String, required: true },
      actorRole: { type: String, required: true },
      metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
    { timestamps: true }
  );

  const financialAuditLogSchema = new mongoose.Schema(
    {
      auditId: { type: String, required: true, unique: true, index: true },
      action: { type: String, required: true, index: true },
      actorId: { type: String, required: true },
      actorRole: { type: String, required: true },
      partnerId: { type: String, default: null, index: true },
      bookingId: { type: String, default: null, index: true },
      settlementId: { type: String, default: null, index: true },
      amount: { type: Number, default: 0 },
      beforeState: { type: mongoose.Schema.Types.Mixed, default: null },
      afterState: { type: mongoose.Schema.Types.Mixed, default: null },
      metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
      ipAddress: { type: String, default: null },
    },
    { timestamps: true }
  );

  const partnerCommissionPaymentSchema = new mongoose.Schema(
    {
      transactionId: { type: String, required: true, unique: true, index: true },
      idempotencyKey: { type: String, unique: true, sparse: true, index: true },
      partnerId: { type: String, required: true, index: true },
      partnerName: { type: String, default: '' },
      razorpayOrderId: { type: String, required: true, unique: true, index: true },
      razorpayPaymentId: { type: String, default: null, index: true },
      amountPaise: { type: Number, required: true, min: 1 },
      amount: { type: Number, required: true, min: 0.01 },
      currency: { type: String, default: 'INR' },
      paymentMode: { type: String, enum: ['test', 'live'], required: true, index: true },
      status: {
        type: String,
        enum: ['CREATED', 'PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'CANCELLED', 'REFUNDED'],
        default: 'CREATED',
        index: true,
      },
      method: { type: String, default: null },
      commissionReference: { type: String, required: true },
      webhookEventIds: { type: [String], default: [] },
      failureReason: { type: String, default: null },
      verifiedAt: { type: Date, default: null },
      capturedAt: { type: Date, default: null },
      metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
    { timestamps: true }
  );

  const commissionWebhookEventSchema = new mongoose.Schema(
    {
      eventId: { type: String, required: true, unique: true, index: true },
      eventType: { type: String, required: true, index: true },
      orderId: { type: String, default: null, index: true },
      paymentId: { type: String, default: null, index: true },
      paymentMode: { type: String, default: 'unknown' },
      status: { type: String, enum: ['IN_FLIGHT', 'PROCESSED', 'IGNORED', 'FAILED'], default: 'IN_FLIGHT' },
      errorMessage: { type: String, default: null },
      processedAt: { type: Date, default: null },
    },
    { timestamps: true }
  );

  const adminUpiSettingsSchema = new mongoose.Schema(
    {
      settingsId: { type: String, required: true, unique: true, default: 'default' },
      upiId: { type: String, default: '' },
      payeeName: { type: String, default: '' },
      paymentPhone: { type: String, default: '' },
      qrImageUrl: { type: String, default: '' },
      qrPublicId: { type: String, default: '' },
      instructions: { type: String, default: 'Pay commission via GPay/UPI and submit your UTR reference for Admin verification.' },
      paymentDeadlineDays: { type: Number, default: 7, min: 1, max: 90 },
      gracePeriodDays: { type: Number, default: 3, min: 0, max: 60 },
      isEnabled: { type: Boolean, default: true },
      changeReason: { type: String, default: '' },
      updatedBy: { type: String, default: 'system' },
    },
    { timestamps: true }
  );

  return {
    PartnerFinancialAccount: conn.model('PartnerFinancialAccount', partnerFinancialAccountSchema),
    PartnerEarning: conn.model('PartnerEarning', partnerEarningSchema),
    CODCollection: conn.model('CODCollection', codCollectionSchema),
    PlatformCommission: conn.model('PlatformCommission', platformCommissionSchema),
    PartnerAdminSettlement: conn.model('PartnerAdminSettlement', partnerAdminSettlementSchema),
    FinancialAdjustment: conn.model('FinancialAdjustment', financialAdjustmentSchema),
    FinancialLedger: conn.model('FinancialLedger', financialLedgerSchema),
    FinancialAuditLog: conn.model('FinancialAuditLog', financialAuditLogSchema),
    PartnerCommissionPayment: conn.model('PartnerCommissionPayment', partnerCommissionPaymentSchema),
    CommissionWebhookEvent: conn.model('CommissionWebhookEvent', commissionWebhookEventSchema),
    AdminUpiSettings: conn.model('AdminUpiSettings', adminUpiSettingsSchema),
    SupportSetting: conn.models.SupportSetting || conn.model('SupportSetting', supportSettingSchema),
    SupportConversation: conn.models.SupportConversation || conn.model('SupportConversation', supportConversationSchema),
    SupportMessage: conn.models.SupportMessage || conn.model('SupportMessage', supportMessageSchema),
  };
}

module.exports = { getFinanceModels };
