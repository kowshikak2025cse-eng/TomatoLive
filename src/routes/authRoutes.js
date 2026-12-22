'use strict';

const express = require('express');
const { z } = require('zod');
const authController = require('../controllers/authController');
const { authenticate } = require('../middleware/authMiddleware');
const { validate } = require('../middleware/validateMiddleware');
const { loginLimiter } = require('../middleware/rateLimitMiddleware');

const router = express.Router();

const menuItemSchema = z.object({
  itemId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  price: z.number().nonnegative(),
  isAvailable: z.boolean().optional(),
  prepTimeMinutes: z.number().int().positive().optional(),
});

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).optional().default('customer'),
  phone: z.string().max(30).optional(),
  adminSetupKey: z.string().optional(),
  vehicleType: z.enum(['bike', 'scooter', 'cycle', 'car']).optional(),
  maxCapacity: z.number().int().min(1).max(10).optional(),
  restaurant: z
    .object({
      name: z.string().min(1),
      description: z.string().optional(),
      address: z.string().optional(),
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      menu: z.array(menuItemSchema).optional(),
    })
    .optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post('/register', validate(registerSchema), authController.register);
router.post('/login', loginLimiter, validate(loginSchema), authController.login);
router.get('/me', authenticate, authController.me);

module.exports = router;
