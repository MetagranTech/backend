const mongoose = require('mongoose');

const supportSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'support_config' },
    supportPhone: { type: String, default: '' },
    supportDisplayName: { type: String, default: 'HomeStepIn Care' },
    callCareEnabled: { type: Boolean, default: false },
    supportAvailability: { type: String, default: '' },
    supportUpdatedBy: { type: String, default: null },
    supportUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = { supportSettingSchema };
