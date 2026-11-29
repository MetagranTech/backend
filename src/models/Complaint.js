const mongoose = require('mongoose');

const COMPLAINT_CATEGORIES = [
  'Service Quality',
  'Worker Behaviour',
  'Payment Issue',
  'Booking Issue',
  'Delay or No Show',
  'App or Technical Issue',
  'Other',
];

const COMPLAINT_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'IN_PROGRESS',
  'WAITING_FOR_CUSTOMER',
  'RESOLVED',
  'REJECTED',
  'CLOSED',
  // Legacy status values retained for backwards-compatibility with existing documents
  'New',
  'Open',
  'Pending',
  'Assigned',
  'Investigating',
  'In Review',
  'Under Review',
  'InProgress',
  'Resolved',
  'Closed',
  'Rejected',
];

const complaintSchema = new mongoose.Schema(
  {
    complaintId: { type: String, unique: true, sparse: true, index: true },
    customId: { type: String, unique: true, sparse: true, index: true },
    bookingId: { type: String, index: true, default: null },
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    bookingSummary: {
      service: String,
      category: String,
      status: String,
      scheduledDate: String,
      scheduledSlot: String,
      totalAmount: Number,
      providerName: String,
    },
    customerId: { type: String, required: true, index: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    customerName: String,
    customerPhone: String,
    customerEmail: String,
    workerId: { type: String, index: true },
    worker: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    category: {
      type: String,
      enum: COMPLAINT_CATEGORIES,
      default: 'Other',
      index: true,
    },
    subject: { type: String, required: true },
    description: { type: String, required: true },
    body: String,
    attachments: [{ type: String }],
    status: {
      type: String,
      enum: COMPLAINT_STATUSES,
      default: 'SUBMITTED',
      index: true,
    },
    adminResponse: { type: String, default: '' },
    adminNotes: { type: String, default: '' },
    assignedAdminId: { type: String, default: null, index: true },
    assignedAdminName: { type: String, default: null },
    assignedTo: String,
    resolvedAt: Date,
    resolvedBy: String,
    followUpMessages: [
      {
        senderId: String,
        senderName: String,
        senderRole: { type: String, enum: ['customer', 'admin'], default: 'customer' },
        message: String,
        createdAt: { type: Date, default: Date.now },
      },
    ],
    statusHistory: [
      {
        status: String,
        at: { type: Date, default: Date.now },
        by: String,
        byName: String,
        byRole: String,
        note: String,
      },
    ],
    history: [{ status: String, at: { type: Date, default: Date.now }, by: String, note: String }],
  },
  { timestamps: true }
);

complaintSchema.index({ customerId: 1, createdAt: -1 });
complaintSchema.index({ status: 1, createdAt: -1 });
complaintSchema.index({ category: 1, createdAt: -1 });

module.exports = mongoose.model('Complaint', complaintSchema);
module.exports.COMPLAINT_CATEGORIES = COMPLAINT_CATEGORIES;
module.exports.COMPLAINT_STATUSES = COMPLAINT_STATUSES;
