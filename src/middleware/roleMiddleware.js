'use strict';

const { ForbiddenError, UnauthorizedError } = require('../utils/errors');

function requireRoles(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new ForbiddenError(
          `Access denied. Required role(s): ${allowedRoles.join(', ')}`,
          'FORBIDDEN'
        )
      );
    }
    return next();
  };
}

module.exports = { requireRoles };
