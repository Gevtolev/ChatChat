const passport = require('passport');
const { shouldUseSecureCookie } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { googleLogin, googleAdminLogin, githubLogin, githubAdminLogin } = require('~/strategies');

/**
 *
 * @param {Express.Application} _app
 * @param {AppConfig} [appConfig]
 */
const configureSocialLogins = async (_app, appConfig) => {
  logger.info('Configuring social logins...');
  const stateOptions = {
    secret: process.env.JWT_SECRET,
    secureCookie: shouldUseSecureCookie(),
    maxAgeMs: appConfig?.registration?.oauthStateTtlMs,
  };

  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    passport.use(googleLogin(stateOptions));
    passport.use('googleAdmin', googleAdminLogin());
  }
  if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
    passport.use(githubLogin(stateOptions));
    passport.use('githubAdmin', githubAdminLogin());
  }
};

module.exports = configureSocialLogins;
