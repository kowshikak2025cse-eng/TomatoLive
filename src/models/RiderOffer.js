'use strict';

const mongoose = require('mongoose');

const OFFER_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED'];

const riderOfferSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
      index: true,
    },
    riderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Rider',
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: OFFER_STATUSES,
      default: 'PENDING',
      required: true,
      index: true,
    },
    distanceMeters: {
      type: Number,
      required: true,
      min: 0,
    },
    score: {
      type: Number,
      default: 0,
    },
    isBatchOffer: {
      type: Boolean,
      default: false,
    },
    offeredAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    respondedAt: {
      type: Date,
      default: null,
    },
    attemptNumber: {
      type: Number,
      default: 1,
      min: 1,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.offer_id = String(ret._id);
        ret.order_id = String(ret.orderId);
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Guarantees at most ONE PENDING offer per order at any instant.
riderOfferSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
    name: 'unique_pending_offer_per_order',
  }
);

// Guarantees at most ONE ACCEPTED offer per order across all time.
riderOfferSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'ACCEPTED' },
    name: 'unique_accepted_offer_per_order',
  }
);

riderOfferSchema.index({ riderId: 1, status: 1, expiresAt: 1 });

const RiderOffer = mongoose.model('RiderOffer', riderOfferSchema);

module.exports = { RiderOffer, OFFER_STATUSES };
