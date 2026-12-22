'use strict';

const express = require('express');
const { z } = require('zod');
const orderController = require('../controllers/orderController');
const { authenticate, authenticateSSE } = require('../middleware/authMiddleware');
const { requireRoles } = require('../middleware/roleMiddleware');
const { validate } = require('../middleware/validateMiddleware');
const { orderLimiter } = require('../middleware/rateLimitMiddleware');

const router = express.Router();

// Note: Zod strips unknown fields such as client-provided "total" or "price".
const createOrderSchema = z.object({
  restaurantId: z.string().min(1),
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        quantity: z.number().int().min(1).max(50),
      })
    )
    .min(1),
  deliveryAddress: z.object({
    street: z.string().max(250).optional().default(''),
    city: z.string().max(120).optional().default(''),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  notes: z.string().max(500).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

router.post(
  '/',
  authenticate,
  requireRoles('customer'),
  orderLimiter,
  validate(createOrderSchema),
  orderController.createOrder
);

router.get('/', authenticate, orderController.listOrders);

router.get(
  '/:id/track',
  authenticateSSE,
  requireRoles('customer', 'admin'),
  orderController.trackOrderSSE
);

router.get('/:id', authenticate, orderController.getOrderById);

router.post(
  '/:id/status',
  authenticate,
  validate(updateStatusSchema),
  orderController.updateStatus
);

module.exports = router;
