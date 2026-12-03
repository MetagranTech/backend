const mongoose = require('mongoose');

const supportConversationSchema = new mongoose.Schema(
  {
    conversationId: { type: String, required: true, unique: true, index: true },
    customerId: { type: String, required: true, unique: true, index: true },
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    customerEmail: { type: String, default: '' },
    status: { type: String, enum: ['OPEN', 'KEPT', 'RESOLVED'], default: 'OPEN', index: true },
    lastMessageText: { type: String, default: '' },
    lastMessageSenderRole: { type: String, enum: ['customer', 'admin', null], default: null },
    lastMessageAt: { type: Date, default: null, index: true },
    unreadByAdmin: { type: Number, default: 0 },
    unreadByCustomer: { type: Number, default: 0 },
    keptByAdminId: { type: String, default: null },
    keptAt: { type: Date, default: null },
  },
  { timestamps: true }
);

supportConversationSchema.index({ updatedAt: -1, status: 1 });
supportConversationSchema.index({ unreadByAdmin: -1, lastMessageAt: -1 });

module.exports = mongoose.model('SupportConversation', supportConversationSchema);
