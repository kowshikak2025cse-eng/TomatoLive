'use strict';

const mongoose = require('mongoose');

const webhookEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    source: {
      type: String,
      default: 'payment_webhook',
    },
    eventType: {
      type: String,
      required: true,
    },
    signatureTimestamp: {
      type: Number,
      required: true,
    },
    payloadHash: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ['PROCESSING', 'PROCESSED', 'REJECTED', 'FAILED'],
      default: 'PROCESSING',
    },
    result: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    receivedAt: {
      type: Date,
      default: Date.now,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);

module.exports = { WebhookEvent };
