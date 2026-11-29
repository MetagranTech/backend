const mongoose = require('mongoose');

const reviewSchema = new mongoose.Schema(
  {
    booking: { type: String, required: true, unique: true, index: true },
    customer: { type: String, index: true },
    worker: { type: String, index: true },
    service: { type: String, index: true },
    serviceId: { type: String, index: true },
    rating: { type: Number, min: 1, max: 5, required: true },
    serviceQuality: { type: Number, min: 1, max: 5, default: null },
    professionalBehaviour: { type: Number, min: 1, max: 5, default: null },
    workQuality: { type: Number, min: 1, max: 5, default: null },
    comment: { type: String, maxlength: 1000, default: '' },
    moderationStatus: {
      type: String,
      enum: ['Approved', 'Rejected', 'Spam', 'Pending'],
      default: 'Approved',
      index: true,
    },
    isDeleted: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Review', reviewSchema);
