'use strict';

const express = require('express');
const paymentController = require('../controllers/paymentController');

const router = express.Router();

// Signature verification happens inside paymentService using req.rawBody.
router.post('/webhook', paymentController.handleWebhook);

module.exports = router;
