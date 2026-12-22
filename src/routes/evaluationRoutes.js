'use strict';

const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { User } = require('../models/User');
const { Rider } = require('../models/Rider');
const { Restaurant } = require('../models/Restaurant');
const { signAccessToken } = require('../services/authService');
const { updateRiderLocation } = require('../services/riderLocationService');
const { validate } = require('../middleware/validateMiddleware');
const { offsetCoordinate } = require('../utils/geoUtils');
const { env } = require('../config/env');

const router = express.Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

const DEFAULT_EVAL_MENU = [
  { itemId: 'item_1', name: 'Classic Veg Biryani', price: 220, isAvailable: true, prepTimeMinutes: 15 },
  { itemId: 'item_2', name: 'Masala Dosa', price: 120, isAvailable: true, prepTimeMinutes: 10 },
  { itemId: 'item_3', name: 'Paneer Butter Masala', price: 250, isAvailable: true, prepTimeMinutes: 18 },
  { itemId: 'item_4', name: 'Filter Coffee', price: 50, isAvailable: true, prepTimeMinutes: 5 },
];

/**
 * Mandatory Evaluation Test Hook: POST /api/eval/actors
 * Enabled ONLY when ENABLE_EVAL_ENDPOINTS=true.
 * Returns the exact schema required by the evaluation harness.
 */
router.post('/actors', validate(actorsSchema), async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_ENDPOINTS) {
      return res.status(404).json({
        success: false,
        message: 'Evaluation endpoints are disabled',
        code: 'EVAL_DISABLED',
      });
    }

    const { riders: riderCount, restaurants: restaurantCount, customers: customerCount, near, rider_capacity } =
      req.body;
    const runTag = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
    const defaultPasswordHash = await bcrypt.hash('EvalPass@123', 4);

    const ridersOut = [];
    for (let i = 0; i < riderCount; i += 1) {
      const user = await User.create({
        name: `Eval Rider ${i + 1}`,
        email: `eval-rider-${runTag}-${i}@tomatolive.test`,
        passwordHash: defaultPasswordHash,
        role: 'rider',
      });
      const rider = await Rider.create({
        userId: user._id,
        name: user.name,
        vehicleType: 'bike',
        maxCapacity: rider_capacity,
        activeOrderCount: 0,
        status: 'AVAILABLE',
      });
      const coords = offsetCoordinate(near.lat, near.lng, 450);
      await updateRiderLocation(rider._id, {
        latitude: coords.lat,
        longitude: coords.lng,
        timestamp: Date.now(),
      });
      const token = signAccessToken({ user, riderId: rider._id });
      ridersOut.push({
        id: String(rider._id),
        token,
        capacity: rider.maxCapacity,
      });
    }

    const restaurantsOut = [];
    for (let i = 0; i < restaurantCount; i += 1) {
      const user = await User.create({
        name: `Eval Restaurant Owner ${i + 1}`,
        email: `eval-rest-${runTag}-${i}@tomatolive.test`,
        passwordHash: defaultPasswordHash,
        role: 'restaurant',
      });
      const coords = offsetCoordinate(near.lat, near.lng, 300);
      const restaurant = await Restaurant.create({
        ownerId: user._id,
        name: `Eval Kitchen ${i + 1}`,
        address: 'Eval Test Zone',
        location: {
          type: 'Point',
          coordinates: [coords.lng, coords.lat],
        },
        isOpen: true,
        averagePrepTimeMinutes: 12,
        menu: DEFAULT_EVAL_MENU,
      });
      const token = signAccessToken({ user, restaurantId: restaurant._id });
      restaurantsOut.push({
        id: String(restaurant._id),
        token,
      });
    }

    const customersOut = [];
    for (let i = 0; i < customerCount; i += 1) {
      const user = await User.create({
        name: `Eval Customer ${i + 1}`,
        email: `eval-cust-${runTag}-${i}@tomatolive.test`,
        passwordHash: defaultPasswordHash,
        role: 'customer',
      });
      const token = signAccessToken({ user });
      customersOut.push({
        id: String(user._id),
        token,
      });
    }

    // Exact top-level response shape mandated by Section 10 of specification.
    return res.status(201).json({
      riders: ridersOut,
      restaurants: restaurantsOut,
      customers: customersOut,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
