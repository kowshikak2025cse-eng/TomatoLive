'use strict';

const express = require('express');
const { z } = require('zod');
const riderController = require('../controllers/riderController');
const { authenticate } = require('../middleware/authMiddleware');
const { requireRoles } = require('../middleware/roleMiddleware');
const { validate } = require('../middleware/validateMiddleware');
const { locationLimiter } = require('../middleware/rateLimitMiddleware');

const router = express.Router();

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

const availabilitySchema = z.object({
  status: z.enum(['OFFLINE', 'AVAILABLE', 'BUSY']),
});

router.get('/nearby', authenticate, requireRoles('admin', 'restaurant'), riderController.getNearbyRiders);

router.get('/:id', authenticate, requireRoles('rider', 'admin'), riderController.getRiderProfile);

router.post(
  '/:id/location',
  authenticate,
  requireRoles('rider', 'admin'),
  locationLimiter,
  validate(locationSchema),
  riderController.postLocation
);

router.patch(
  '/:id/availability',
  authenticate,
  requireRoles('rider', 'admin'),
  validate(availabilitySchema),
  riderController.updateAvailability
);

router.get(
  '/:id/offers',
  authenticate,
  requireRoles('rider', 'admin'),
  riderController.getOffers
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles('rider', 'admin'),
  riderController.acceptOfferHandler
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRoles('rider', 'admin'),
  riderController.rejectOfferHandler
);

module.exports = router;
