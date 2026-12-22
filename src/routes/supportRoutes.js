'use strict';

const express = require('express');
const { z } = require('zod');
const supportController = require('../controllers/supportController');
const { authenticate } = require('../middleware/authMiddleware');
const { requireRoles } = require('../middleware/roleMiddleware');
const { validate } = require('../middleware/validateMiddleware');
const { supportLimiter } = require('../middleware/rateLimitMiddleware');

const router = express.Router();

const askSchema = z.object({
  orderId: z.string().min(1),
  question: z.string().min(2).max(1000),
});

router.post(
  '/ask',
  authenticate,
  requireRoles('customer', 'admin'),
  supportLimiter,
  validate(askSchema),
  supportController.askSupport
);

router.get(
  '/orders/:id/delay-classification',
  authenticate,
  requireRoles('customer', 'restaurant', 'admin'),
  supportController.classifyDelay
);

module.exports = router;
