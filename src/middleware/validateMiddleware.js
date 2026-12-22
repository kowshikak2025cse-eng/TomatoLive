'use strict';

const { BadRequestError } = require('../utils/errors');

/**
 * Validates req[source] against a Zod schema and replaces it with parsed output.
 */
function validate(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const issues = result.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      const firstMessage = issues[0]
        ? `${issues[0].path ? `${issues[0].path}: ` : ''}${issues[0].message}`
        : 'Validation error';
      return next(new BadRequestError(firstMessage, 'VALIDATION_ERROR', issues));
    }
    req[source] = result.data;
    return next();
  };
}

module.exports = { validate };
