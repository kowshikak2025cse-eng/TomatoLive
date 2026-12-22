'use strict';

const express = require('express');
const { z } = require('zod');
const restaurantController = require('../controllers/restaurantController');
const { authenticate } = require('../middleware/authMiddleware');
const { requireRoles } = require('../middleware/roleMiddleware');
const { validate } = require('../middleware/validateMiddleware');

const router = express.Router();

const menuItemSchema = z.object({
  itemId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  price: z.number().nonnegative(),
  isAvailable: z.boolean().optional(),
  prepTimeMinutes: z.number().int().positive().optional(),
});

const createRestaurantSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(500).optional(),
  address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  averagePrepTimeMinutes: z.number().int().min(1).max(180).optional(),
  ownerId: z.string().optional(),
  menu: z.array(menuItemSchema).optional(),
});

const updateMenuSchema = z.object({
  menu: z.array(menuItemSchema),
});

const toggleOpenSchema = z.object({
  isOpen: z.boolean(),
});

router.get('/', restaurantController.listRestaurants);
router.get('/:id', restaurantController.getRestaurantById);
router.post(
  '/',
  authenticate,
  requireRoles('restaurant', 'admin'),
  validate(createRestaurantSchema),
  restaurantController.createRestaurant
);
router.put(
  '/:id/menu',
  authenticate,
  requireRoles('restaurant', 'admin'),
  validate(updateMenuSchema),
  restaurantController.updateMenu
);
router.patch(
  '/:id/status',
  authenticate,
  requireRoles('restaurant', 'admin'),
  validate(toggleOpenSchema),
  restaurantController.toggleOpen
);

module.exports = router;
