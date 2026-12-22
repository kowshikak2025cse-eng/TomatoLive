'use strict';

const { Restaurant } = require('../models/Restaurant');
const { BadRequestError, ForbiddenError, NotFoundError } = require('../utils/errors');

async function createRestaurant(req, res, next) {
  try {
    const { name, description, address, lat, lng, averagePrepTimeMinutes, menu } = req.body;
    const ownerId = req.user.role === 'admin' && req.body.ownerId ? req.body.ownerId : req.user.id;

    const restaurant = await Restaurant.create({
      ownerId,
      name,
      description: description || '',
      address: address || '',
      location: {
        type: 'Point',
        coordinates: [lng, lat],
      },
      averagePrepTimeMinutes: averagePrepTimeMinutes || 15,
      menu: menu || [],
      isOpen: true,
    });

    return res.status(201).json({
      success: true,
      data: restaurant.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
}

async function listRestaurants(req, res, next) {
  try {
    const filter = {};
    if (req.query.isOpen === 'true') filter.isOpen = true;
    if (req.query.isOpen === 'false') filter.isOpen = false;

    const restaurants = await Restaurant.find(filter).sort({ createdAt: -1 }).limit(100);
    return res.status(200).json({
      success: true,
      data: {
        restaurants: restaurants.map((r) => r.toJSON()),
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function getRestaurantById(req, res, next) {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) {
      return next(new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND'));
    }
    return res.status(200).json({
      success: true,
      data: restaurant.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
}

async function updateMenu(req, res, next) {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) {
      return next(new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND'));
    }
    if (req.user.role !== 'admin' && String(restaurant.ownerId) !== String(req.user.id)) {
      return next(new ForbiddenError('You can only update your own restaurant menu', 'FORBIDDEN'));
    }
    if (!Array.isArray(req.body.menu)) {
      return next(new BadRequestError('menu array is required', 'INVALID_MENU'));
    }

    restaurant.menu = req.body.menu;
    await restaurant.save();

    return res.status(200).json({
      success: true,
      data: restaurant.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
}

async function toggleOpen(req, res, next) {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) {
      return next(new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND'));
    }
    if (req.user.role !== 'admin' && String(restaurant.ownerId) !== String(req.user.id)) {
      return next(new ForbiddenError('You can only update your own restaurant', 'FORBIDDEN'));
    }

    restaurant.isOpen = req.body.isOpen;
    await restaurant.save();

    return res.status(200).json({
      success: true,
      data: restaurant.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  createRestaurant,
  listRestaurants,
  getRestaurantById,
  updateMenu,
  toggleOpen,
};
