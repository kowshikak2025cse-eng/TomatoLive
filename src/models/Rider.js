'use strict';

const mongoose = require('mongoose');

const RIDER_STATUSES = ['OFFLINE', 'AVAILABLE', 'BUSY'];

const riderSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
      index: true,
    },
    name: {
      type: String,
      trim: true,
      default: '',
    },
    vehicleType: {
      type: String,
      enum: ['bike', 'scooter', 'cycle', 'car'],
      default: 'bike',
    },
    maxCapacity: {
      type: Number,
      required: true,
      default: 2,
      min: 1,
      max: 10,
    },
    activeOrderCount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    activeOrderIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'Order',
      default: [],
    },
    status: {
      type: String,
      enum: RIDER_STATUSES,
      default: 'AVAILABLE',
      index: true,
    },
    lastSeenAt: {
      type: Date,
      default: null,
    },
    lastAssignedAt: {
      type: Date,
      default: null,
    },
    lastLocation: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      updatedAt: { type: Date, default: null },
    },
    completedDeliveries: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

riderSchema.index({ status: 1, activeOrderCount: 1, maxCapacity: 1 });

const Rider = mongoose.model('Rider', riderSchema);

module.exports = { Rider, RIDER_STATUSES };
