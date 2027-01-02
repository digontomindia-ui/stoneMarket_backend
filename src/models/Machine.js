const mongoose = require('mongoose');

const machineSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, index: true },
    business_types: {
      type: [String],
      enum: ['mining', 'manufacturer'],
      default: ['mining', 'manufacturer'],
    },
    description: { type: String, default: '' },
    sort_order: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Machine', machineSchema);
