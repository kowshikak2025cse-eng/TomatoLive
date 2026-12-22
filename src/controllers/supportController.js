'use strict';

const {
  answerSupportQuestion,
  getDelayClassification,
} = require('../services/supportService');

async function askSupport(req, res, next) {
  try {
    const result = await answerSupportQuestion({
      orderId: req.body.orderId,
      question: req.body.question,
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

async function classifyDelay(req, res, next) {
  try {
    const result = await getDelayClassification(req.params.id, req.user);
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = { askSupport, classifyDelay };
