'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { User, ROLES } = require('../models/User');
const { Rider } = require('../models/Rider');
const { Restaurant } = require('../models/Restaurant');
const { env } = require('../config/env');
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} = require('../utils/errors');

const SALT_ROUNDS = env.NODE_ENV === 'test' ? 6 : 10;

function signAccessToken({ user, riderId = null, restaurantId = null }) {
  const payload = {
    sub: String(user._id),
    role: user.role,
    email: user.email,
  };
  if (riderId) payload.riderId = String(riderId);
  if (restaurantId) payload.restaurantId = String(restaurantId);

  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN,
  });
}

async function resolveActorContext(user) {
  let riderId = null;
  let restaurantId = null;

  if (user.role === 'rider') {
    const rider = await Rider.findOne({ userId: user._id }).select('_id').lean();
    if (rider) riderId = String(rider._id);
  } else if (user.role === 'restaurant') {
    const restaurant = await Restaurant.findOne({ ownerId: user._id }).select('_id').lean();
    if (restaurant) restaurantId = String(restaurant._id);
  }

  return { riderId, restaurantId };
}

async function registerUser({
  name,
  email,
  password,
  role = 'customer',
  phone = '',
  adminSetupKey,
  vehicleType = 'bike',
  maxCapacity = 2,
  restaurant,
}) {
  if (!ROLES.includes(role)) {
    throw new BadRequestError(`Invalid role: ${role}`, 'INVALID_ROLE');
  }

  if (role === 'admin') {
    const allowedByFlag = env.ALLOW_ADMIN_SIGNUP;
    const allowedByKey =
      Boolean(env.ADMIN_SETUP_KEY) && adminSetupKey === env.ADMIN_SETUP_KEY;
    if (!allowedByFlag && !allowedByKey) {
      throw new ForbiddenError(
        'Admin registration is disabled. Contact system administrator.',
        'ADMIN_SIGNUP_DISABLED'
      );
    }
  }

  const normalizedEmail = email.toLowerCase().trim();
  const existing = await User.findOne({ email: normalizedEmail }).lean();
  if (existing) {
    throw new ConflictError('An account with this email already exists', 'EMAIL_EXISTS');
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const user = await User.create({
    name,
    email: normalizedEmail,
    passwordHash,
    role,
    phone,
  });

  let riderDoc = null;
  let restaurantDoc = null;

  if (role === 'rider') {
    riderDoc = await Rider.create({
      userId: user._id,
      name: user.name,
      vehicleType,
      maxCapacity,
      status: 'AVAILABLE',
    });
  } else if (role === 'restaurant' && restaurant) {
    restaurantDoc = await Restaurant.create({
      ownerId: user._id,
      name: restaurant.name,
      description: restaurant.description || '',
      address: restaurant.address || '',
      location: {
        type: 'Point',
        coordinates: [restaurant.lng, restaurant.lat],
      },
      menu: restaurant.menu || [],
      isOpen: true,
    });
  }

  const token = signAccessToken({
    user,
    riderId: riderDoc?._id || null,
    restaurantId: restaurantDoc?._id || null,
  });

  return {
    user: {
      ...user.toJSON(),
      ...(riderDoc ? { riderId: String(riderDoc._id) } : {}),
      ...(restaurantDoc ? { restaurantId: String(restaurantDoc._id) } : {}),
    },
    ...(riderDoc ? { rider: riderDoc.toJSON() } : {}),
    ...(restaurantDoc ? { restaurant: restaurantDoc.toJSON() } : {}),
    token,
  };
}

async function loginUser({ email, password }) {
  const normalizedEmail = email.toLowerCase().trim();
  const user = await User.findOne({ email: normalizedEmail }).select('+passwordHash');

  if (!user || !user.isActive) {
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const matches = await bcrypt.compare(password, user.passwordHash);
  if (!matches) {
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const { riderId, restaurantId } = await resolveActorContext(user);
  const token = signAccessToken({ user, riderId, restaurantId });

  return {
    user: {
      ...user.toJSON(),
      ...(riderId ? { riderId } : {}),
      ...(restaurantId ? { restaurantId } : {}),
    },
    token,
  };
}

async function getCurrentUser(userId) {
  const user = await User.findById(userId);
  if (!user) {
    throw new UnauthorizedError('User not found', 'USER_NOT_FOUND');
  }
  const { riderId, restaurantId } = await resolveActorContext(user);
  return {
    ...user.toJSON(),
    ...(riderId ? { riderId } : {}),
    ...(restaurantId ? { restaurantId } : {}),
  };
}

module.exports = {
  signAccessToken,
  registerUser,
  loginUser,
  getCurrentUser,
  resolveActorContext,
};
