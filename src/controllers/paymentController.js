'use strict';

const { processPaymentWebhook } = require('../services/paymentService');

async function handleWebhook(req, res, next) {
  try {
    const signatureHeader = req.headers['x-signature'];
    const rawBodyBuffer = req.rawBody !== undefined ? req.rawBody : req.body;

    const result = await processPaymentWebhook({
      rawBodyBuffer,
      signatureHeader,
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = { handleWebhook };
