'use strict';

require('dotenv').config();
const bcrypt = require('bcryptjs');
const { connectDatabase, disconnectDatabase } = require('../src/config/database');
const { closeRedisClients } = require('../src/config/redis');
const { User } = require('../src/models/User');
const { Restaurant } = require('../src/models/Restaurant');
const { Rider } = require('../src/models/Rider');
const { updateRiderLocation } = require('../src/services/riderLocationService');

async function seed() {
  await connectDatabase();

  const passHash = await bcrypt.hash('DemoPass@123', 10);

  const admin = await User.findOneAndUpdate(
    { email: 'admin@tomatolive.dev' },
    { $setOnInsert: { name: 'System Admin', email: 'admin@tomatolive.dev', passwordHash: passHash, role: 'admin' } },
    { upsert: true, new: true }
  );

  const restOwner = await User.findOneAndUpdate(
    { email: 'chef@spiceroute.dev' },
    { $setOnInsert: { name: 'Spice Route Owner', email: 'chef@spiceroute.dev', passwordHash: passHash, role: 'restaurant' } },
    { upsert: true, new: true }
  );

  const restaurant = await Restaurant.findOneAndUpdate(
    { ownerId: restOwner._id, name: 'Spice Route Kitchen' },
    {
      $setOnInsert: {
        ownerId: restOwner._id,
        name: 'Spice Route Kitchen',
        description: 'Authentic South Indian & North Indian favorites',
        address: 'MG Road, Kochi',
        location: { type: 'Point', coordinates: [76.2999, 9.9816] },
        isOpen: true,
        averagePrepTimeMinutes: 15,
        menu: [
          { itemId: 'item_biryani', name: 'Malabar Veg Biryani', price: 220, isAvailable: true, prepTimeMinutes: 15 },
          { itemId: 'item_dosa', name: 'Ghee Roast Dosa', price: 110, isAvailable: true, prepTimeMinutes: 10 },
          { itemId: 'item_paneer', name: 'Paneer Butter Masala', price: 250, isAvailable: true, prepTimeMinutes: 18 },
        ],
      },
    },
    { upsert: true, new: true }
  );

  const customer = await User.findOneAndUpdate(
    { email: 'customer@tomatolive.dev' },
    { $setOnInsert: { name: 'Meera Menon', email: 'customer@tomatolive.dev', passwordHash: passHash, role: 'customer' } },
    { upsert: true, new: true }
  );

  const riderUser = await User.findOneAndUpdate(
    { email: 'rider@tomatolive.dev' },
    { $setOnInsert: { name: 'Rahul Dev', email: 'rider@tomatolive.dev', passwordHash: passHash, role: 'rider' } },
    { upsert: true, new: true }
  );

  const rider = await Rider.findOneAndUpdate(
    { userId: riderUser._id },
    {
      $setOnInsert: {
        userId: riderUser._id,
        name: riderUser.name,
        vehicleType: 'bike',
        maxCapacity: 2,
        status: 'AVAILABLE',
      },
    },
    { upsert: true, new: true }
  );

  await updateRiderLocation(rider._id, {
    latitude: 9.9825,
    longitude: 76.2985,
    timestamp: Date.now(),
  });

  console.log('Seed completed successfully:');
  console.log(`  Admin:      ${admin.email} / DemoPass@123`);
  console.log(`  Restaurant: ${restOwner.email} / DemoPass@123 (restaurantId=${restaurant._id})`);
  console.log(`  Customer:   ${customer.email} / DemoPass@123`);
  console.log(`  Rider:      ${riderUser.email} / DemoPass@123 (riderId=${rider._id})`);

  await closeRedisClients();
  await disconnectDatabase();
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
