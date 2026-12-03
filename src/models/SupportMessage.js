const mongoose = require('mongoose');

const supportMessageSchema = new mongoose.Schema(
  {
    messageId: { type: String, required: true, unique: true, index: true },
    conversationId: { type: String, required: true, index: true },
    customerId: { type: String, required: true, index: true },
    senderId: { type: String, required: true },
    senderRole: { type: String, enum: ['customer', 'admin'], required: true },
    senderName: { type: String, default: '' },
    text: { type: String, required: true, maxlength: 2000 },
    clientMessageId: { type: String, default: null },
    readByAdmin: { type: Boolean, default: false },
    readByAdminAt: { type: Date, default: null },
    readByCustomer: { type: Boolean, default: false },
    readByCustomerAt: { type: Date, default: null },
  },
  { timestamps: true }
);

supportMessageSchema.index({ conversationId: 1, createdAt: 1 });
supportMessageSchema.index(
  { conversationId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: 'string' } } }
);

module.exports = mongoose.model('SupportMessage', supportMessageSchema);
