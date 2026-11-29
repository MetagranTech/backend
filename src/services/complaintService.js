const Complaint = require('../models/Complaint');
const { COMPLAINT_CATEGORIES } = require('../models/Complaint');

const CANONICAL_COMPLAINT_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'IN_PROGRESS',
  'WAITING_FOR_CUSTOMER',
  'RESOLVED',
  'REJECTED',
  'CLOSED',
];

const PENDING_COMPLAINT_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'IN_PROGRESS',
  'WAITING_FOR_CUSTOMER',
];

const ACTIVE_COMPLAINT_STATUS_VARIANTS = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'IN_PROGRESS',
  'WAITING_FOR_CUSTOMER',
  'New',
  'Open',
  'Pending',
  'Assigned',
  'Investigating',
  'In Review',
  'Under Review',
  'InProgress',
];

const LEGACY_TO_CANONICAL = {
  new: 'SUBMITTED',
  open: 'SUBMITTED',
  pending: 'SUBMITTED',
  submitted: 'SUBMITTED',
  assigned: 'UNDER_REVIEW',
  investigating: 'UNDER_REVIEW',
  'in review': 'UNDER_REVIEW',
  'under review': 'UNDER_REVIEW',
  under_review: 'UNDER_REVIEW',
  inprogress: 'IN_PROGRESS',
  'in progress': 'IN_PROGRESS',
  in_progress: 'IN_PROGRESS',
  waiting_for_customer: 'WAITING_FOR_CUSTOMER',
  'waiting for customer': 'WAITING_FOR_CUSTOMER',
  resolved: 'RESOLVED',
  rejected: 'REJECTED',
  closed: 'CLOSED',
};

function normalizeComplaintStatus(raw) {
  if (!raw) return 'SUBMITTED';
  const key = String(raw).trim().toLowerCase();
  return LEGACY_TO_CANONICAL[key] || (CANONICAL_COMPLAINT_STATUSES.includes(String(raw).toUpperCase()) ? String(raw).toUpperCase() : 'SUBMITTED');
}

function normalizeComplaintCategory(raw) {
  if (!raw) return 'Other';
  const match = COMPLAINT_CATEGORIES.find(c => c.toLowerCase() === String(raw).trim().toLowerCase());
  return match || 'Other';
}

function serializeComplaint(doc) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const canonicalId = obj.complaintId || obj.customId || String(obj._id);
  const canonicalStatus = normalizeComplaintStatus(obj.status);

  const rawHistory = Array.isArray(obj.statusHistory) && obj.statusHistory.length > 0
    ? obj.statusHistory
    : Array.isArray(obj.history)
    ? obj.history
    : [];

  return {
    id: canonicalId,
    _id: obj._id ? String(obj._id) : undefined,
    complaintId: canonicalId,
    customId: obj.customId || canonicalId,
    customerId: obj.customerId || '',
    customerName: obj.customerName || 'Customer',
    customerPhone: obj.customerPhone || '',
    customerEmail: obj.customerEmail || '',
    bookingId: obj.bookingId || null,
    bookingSummary: obj.bookingSummary || null,
    workerId: obj.workerId || null,
    category: normalizeComplaintCategory(obj.category),
    subject: obj.subject || '',
    description: obj.description || obj.body || '',
    attachments: Array.isArray(obj.attachments) ? obj.attachments : [],
    status: canonicalStatus,
    adminResponse: obj.adminResponse || obj.adminNotes || '',
    assignedAdminId: obj.assignedAdminId || obj.assignedTo || null,
    assignedAdminName: obj.assignedAdminName || null,
    followUpMessages: Array.isArray(obj.followUpMessages) ? obj.followUpMessages : [],
    statusHistory: rawHistory.map(h => ({
      status: normalizeComplaintStatus(h.status),
      at: h.at || obj.createdAt,
      by: h.by || '',
      byName: h.byName || '',
      byRole: h.byRole || '',
      note: h.note || '',
    })),
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
    resolvedAt: obj.resolvedAt || null,
    resolvedBy: obj.resolvedBy || null,
  };
}

async function getComplaintCountsFromDb() {
  const allDocs = await Complaint.find({}).select('status').lean();
  const counts = {
    all: allDocs.length,
    pending: 0,
    SUBMITTED: 0,
    UNDER_REVIEW: 0,
    IN_PROGRESS: 0,
    WAITING_FOR_CUSTOMER: 0,
    RESOLVED: 0,
    REJECTED: 0,
    CLOSED: 0,
  };

  for (const doc of allDocs) {
    const st = normalizeComplaintStatus(doc.status);
    if (typeof counts[st] === 'number') {
      counts[st] += 1;
    }
    if (PENDING_COMPLAINT_STATUSES.includes(st)) {
      counts.pending += 1;
    }
  }
  return counts;
}

module.exports = {
  COMPLAINT_CATEGORIES,
  CANONICAL_COMPLAINT_STATUSES,
  PENDING_COMPLAINT_STATUSES,
  ACTIVE_COMPLAINT_STATUS_VARIANTS,
  normalizeComplaintStatus,
  normalizeComplaintCategory,
  serializeComplaint,
  getComplaintCountsFromDb,
};
