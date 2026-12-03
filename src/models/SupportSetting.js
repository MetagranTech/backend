const mongoose = require('mongoose');

const supportSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'support_config' },
    supportPhone: { type: String, default: '+91 80 6900 4746' },
    supportDisplayName: { type: String, default: 'HomeStepIn Care' },
    callCareEnabled: { type: Boolean, default: true },
    supportAvailability: { type: String, default: '24/7 Customer Support' },
    supportUpdatedBy: { type: String, default: null },
    supportUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = { supportSettingSchema };
