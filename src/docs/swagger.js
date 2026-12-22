'use strict';

const swaggerSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Production-quality food delivery order dispatch and live tracking backend for India AI Open 2026. Supports JWT auth across 4 roles, server-priced idempotent orders, Redis GEO rider tracking, concurrency-safe BullMQ dispatch, SSE live tracking, HMAC-SHA256 payment webhooks, and grounded AI customer support.',
  },
  servers: [
    {
      url: '/',
      description: 'Current server',
    },
  ],
  tags: [
    { name: 'Health', description: 'Service readiness checks' },
    { name: 'Auth', description: 'Registration, login, and profile (M1)' },
    { name: 'Restaurants', description: 'Restaurant & menu management' },
    { name: 'Orders', description: 'Order placement, status transitions, and live tracking (M2, M5)' },
    { name: 'Riders', description: 'GPS pings, availability, and dispatch offers (M3, M4)' },
    { name: 'Payments', description: 'HMAC-SHA256 signed payment webhooks (M6)' },
    { name: 'Support', description: 'Grounded AI support and delay classification (M7)' },
    { name: 'Evaluation', description: 'Evaluation test hooks (ENABLE_EVAL_ENDPOINTS=true)' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          message: { type: 'string', example: 'Error description' },
          code: { type: 'string', example: 'ERROR_CODE' },
        },
      },
      SuccessEnvelope: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          data: { type: 'object' },
        },
      },
      MenuItem: {
        type: 'object',
        required: ['itemId', 'name', 'price'],
        properties: {
          itemId: { type: 'string', example: 'item_1' },
          name: { type: 'string', example: 'Paneer Butter Masala' },
          description: { type: 'string', example: 'Rich tomato cream curry' },
          price: { type: 'number', example: 250 },
          isAvailable: { type: 'boolean', example: true },
          prepTimeMinutes: { type: 'integer', example: 15 },
        },
      },
    },
    responses: {
      Unauthorized: {
        description: 'Missing, invalid, or expired JWT token',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
            example: { success: false, message: 'Authentication token required', code: 'TOKEN_MISSING' },
          },
        },
      },
      Forbidden: {
        description: 'Authenticated user lacks required role or resource ownership',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
            example: { success: false, message: 'Forbidden', code: 'FORBIDDEN' },
          },
        },
      },
      NotFound: {
        description: 'Resource not found',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
            example: { success: false, message: 'Resource not found', code: 'NOT_FOUND' },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Health and readiness check',
        responses: {
          200: {
            description: 'Service healthy',
            content: {
              'application/json': {
                example: {
                  success: true,
                  data: { status: 'ok', mongodb: 'connected', redis: 'connected', uptimeSeconds: 42 },
                },
              },
            },
          },
          503: { description: 'Database or Redis unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a new user',
        description: 'Creates a customer, restaurant, rider (auto-creates Rider profile), or admin (requires ALLOW_ADMIN_SIGNUP or ADMIN_SETUP_KEY).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string', example: 'Asha Nair' },
                  email: { type: 'string', example: 'asha@example.com' },
                  password: { type: 'string', example: 'StrongPass@123' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'], default: 'customer' },
                  phone: { type: 'string', example: '+919876543210' },
                  vehicleType: { type: 'string', enum: ['bike', 'scooter', 'cycle', 'car'] },
                  maxCapacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Registered successfully with JWT token' },
          400: { description: 'Validation error' },
          403: { description: 'Admin signup disabled' },
          409: { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and receive JWT access token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', example: 'asha@example.com' },
                  password: { type: 'string', example: 'StrongPass@123' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated successfully' },
          401: { description: 'Invalid credentials' },
          429: { description: 'Rate limit exceeded' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: 'Current user profile' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'List restaurants',
        parameters: [{ name: 'isOpen', in: 'query', schema: { type: 'boolean' } }],
        responses: { 200: { description: 'List of restaurants' } },
      },
      post: {
        tags: ['Restaurants'],
        summary: 'Create a restaurant (restaurant or admin role)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'lat', 'lng'],
                properties: {
                  name: { type: 'string', example: 'Spice Route Kitchen' },
                  description: { type: 'string' },
                  address: { type: 'string', example: 'MG Road, Kochi' },
                  lat: { type: 'number', example: 9.9816 },
                  lng: { type: 'number', example: 76.2999 },
                  averagePrepTimeMinutes: { type: 'integer', example: 15 },
                  menu: { type: 'array', items: { $ref: '#/components/schemas/MenuItem' } },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Restaurant created' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/restaurants/{id}': {
      get: {
        tags: ['Restaurants'],
        summary: 'Get restaurant details and menu',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Restaurant details' }, 404: { $ref: '#/components/responses/NotFound' } },
      },
    },
    '/api/restaurants/{id}/menu': {
      put: {
        tags: ['Restaurants'],
        summary: 'Update restaurant menu (owner or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['menu'],
                properties: { menu: { type: 'array', items: { $ref: '#/components/schemas/MenuItem' } } },
              },
            },
          },
        },
        responses: { 200: { description: 'Menu updated' }, 403: { $ref: '#/components/responses/Forbidden' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create a new order (customer role, idempotent, server-side pricing)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            example: 'order-req-001',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'items', 'deliveryAddress'],
                properties: {
                  restaurantId: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['itemId', 'quantity'],
                      properties: {
                        itemId: { type: 'string', example: 'item_1' },
                        quantity: { type: 'integer', example: 1 },
                      },
                    },
                  },
                  deliveryAddress: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      street: { type: 'string', example: '12 Marine Drive' },
                      city: { type: 'string', example: 'Kochi' },
                      lat: { type: 'number', example: 9.978 },
                      lng: { type: 'number', example: 76.28 },
                    },
                  },
                  notes: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Order created',
            content: {
              'application/json': {
                example: {
                  success: true,
                  data: { id: '6767...', status: 'PLACED', total: 250, paymentStatus: 'PENDING' },
                },
              },
            },
          },
          200: { description: 'Idempotent replay of existing order' },
          400: { description: 'Missing Idempotency-Key or validation error' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
      get: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated role',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string' } },
          { name: 'page', in: 'query', schema: { type: 'integer' } },
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
        ],
        responses: { 200: { description: 'Paginated order list' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details (authorized owner/restaurant/assigned rider/admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'Order details' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status (enforces state machine, roles, and payment verification)',
        description:
          'Allowed transitions: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. Cancellation rules differ by role. Transitioning to READY asynchronously enqueues a BullMQ dispatch job.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string', example: 'Item out of stock' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order status updated' },
          403: { $ref: '#/components/responses/Forbidden' },
          409: { description: 'Illegal status transition, payment missing, or cancellation forbidden' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Live order tracking via Server-Sent Events (SSE)',
        description: 'Streams snapshot, status, payment, assignment, and rider location events with estimated ETA. Supports Last-Event-ID reconnection.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'Last-Event-ID', in: 'header', schema: { type: 'string' } },
        ],
        responses: {
          200: {
            description: 'SSE stream (text/event-stream)',
            content: {
              'text/event-stream': {
                example: 'event: location\ndata: {"latitude":10.123,"longitude":76.123,"eta":8,"eta_is_estimate":true}\n\n',
              },
            },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/riders/nearby': {
      get: {
        tags: ['Riders'],
        summary: 'Find nearby online riders via Redis GEO (admin/restaurant)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'radius', in: 'query', schema: { type: 'integer' } },
        ],
        responses: { 200: { description: 'Nearby online riders' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Push rider GPS ping (Redis GEO only, no MongoDB write)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['latitude', 'longitude'],
                properties: {
                  latitude: { type: 'number', example: 10.123 },
                  longitude: { type: 'number', example: 76.123 },
                  timestamp: { type: 'string', example: '2026-12-22T07:00:00.000Z' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Location updated in Redis GEO' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'Get active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Pending rider offers',
            content: {
              'application/json': {
                example: {
                  success: true,
                  offers: [{ offer_id: '...', order_id: '...' }],
                  data: { offers: [{ offer_id: '...', order_id: '...' }] },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer (idempotent, concurrency-safe)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Offer accepted and order assigned atomically' },
          403: { $ref: '#/components/responses/Forbidden' },
          409: { description: 'Offer expired, already assigned, or rider at max capacity' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending dispatch offer and re-enqueue dispatch',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Offer rejected' },
          409: { description: 'Offer expired or not pending' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (HMAC-SHA256 verified against raw body)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            example: 't=1734850000,v1=<hex_hmac_sha256>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'payment_event_001' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number', example: 250 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook processed (or idempotent duplicate ignored)' },
          400: { description: 'Amount mismatch or invalid payload' },
          401: { description: 'Invalid signature or expired timestamp' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Grounded AI customer support using real order/location/payment tools',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['orderId', 'question'],
                properties: {
                  orderId: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Grounded answer with toolData and delayClassification' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/support/orders/{id}/delay-classification': {
      get: {
        tags: ['Support'],
        summary: 'Structured delay classification for operations',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Delay category, reason, evidence, and confidence' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create seeded evaluation actors (enabled only when ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 10 },
                  restaurants: { type: 'integer', example: 5 },
                  customers: { type: 'integer', example: 10 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 10.123 },
                      lng: { type: 'number', example: 76.123 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created riders, restaurants, and customers with JWT tokens' },
          404: { description: 'Disabled (ENABLE_EVAL_ENDPOINTS is not true)' },
        },
      },
    },
  },
};

module.exports = { swaggerSpec };
