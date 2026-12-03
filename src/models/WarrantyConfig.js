const mongoose = require('mongoose');

const warrantyOverrideSchema = new mongoose.Schema(
  {
    category: { type: String, trim: true },
    service: { type: String, trim: true },
    warrantyDays: { type: Number, required: true, min: 0, max: 365 },
    enabled: { type: Boolean, default: true },
  },
  { _id: false }
);

const warrantyAuditEntrySchema = new mongoose.Schema(
  {
    changedAt: { type: Date, default: Date.now },
    changedBy: { type: String, required: true },
    changedByName: { type: String, default: 'Admin' },
    previousEnabled: { type: Boolean },
    newEnabled: { type: Boolean },
    previousDefaultDays: { type: Number },
    newDefaultDays: { type: Number },
    previousServiceOverrides: { type: [warrantyOverrideSchema], default: undefined },
    newServiceOverrides: { type: [warrantyOverrideSchema], default: undefined },
    previousCategoryOverrides: { type: [warrantyOverrideSchema], default: undefined },
    newCategoryOverrides: { type: [warrantyOverrideSchema], default: undefined },
    categoryOverridesCount: { type: Number, default: 0 },
    serviceOverridesCount: { type: Number, default: 0 },
    policyVersion: { type: Number, default: 1 },
    effectiveFrom: { type: Date },
    reason: { type: String, default: '' },
  },
  { _id: false }
);

const warrantyConfigSchema = new mongoose.Schema(
  {
    configKey: { type: String, unique: true, default: 'GLOBAL_WARRANTY', index: true },
    enabled: { type: Boolean, default: true },
    defaultWarrantyDays: { type: Number, required: true, min: 0, max: 365, default: 7 },
    policyVersion: { type: Number, default: 1 },
    categoryOverrides: { type: [warrantyOverrideSchema], default: [] },
    serviceOverrides: { type: [warrantyOverrideSchema], default: [] },
    effectiveFrom: { type: Date, default: () => new Date(0) },
    updatedBy: { type: String, default: null },
    updatedByName: { type: String, default: null },
    auditHistory: { type: [warrantyAuditEntrySchema], default: [] },
  },
  { timestamps: true }
);

module.exports = mongoose.model('WarrantyConfig', warrantyConfigSchema);
