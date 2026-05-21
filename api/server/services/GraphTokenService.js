const { logger } = require('@librechat/data-schemas');

async function getGraphApiToken() {
  logger.warn('[GraphTokenService] Graph API unavailable: OpenID provider removed');
  throw new Error('Graph token acquisition failed: OpenID provider removed');
}

module.exports = {
  getGraphApiToken,
};
