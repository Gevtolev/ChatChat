const { logger } = require('@librechat/data-schemas');

/**
 * @import { TPrincipalSearchResult } from 'librechat-data-provider'
 */

const entraIdPrincipalFeatureEnabled = () => false;

const createGraphClient = async () => {
  logger.warn('[GraphApiService] Graph API unavailable: OpenID provider removed');
  throw new Error('Graph API requires OpenID provider');
};

const exchangeTokenForGraphAccess = async () => {
  throw new Error('Graph API requires OpenID provider');
};

/** @returns {Promise<TPrincipalSearchResult[]>} */
const searchEntraIdPrincipals = async () => [];

/** @returns {Promise<string[]>} */
const getUserEntraGroups = async () => [];

/** @returns {Promise<string[]>} */
const getUserOwnedEntraGroups = async () => [];

/** @returns {Promise<string[]>} */
const getGroupMembers = async () => [];

/** @returns {Promise<string[]>} */
const getGroupOwners = async () => [];

const getEntraGroupDetailsBatch = async () => [];

const testGraphApiAccess = async () => ({
  userAccess: false,
  peopleAccess: false,
  groupsAccess: false,
  usersEndpointAccess: false,
  groupsEndpointAccess: false,
  errors: ['Graph API unavailable: OpenID provider removed'],
});

module.exports = {
  getGroupMembers,
  getGroupOwners,
  createGraphClient,
  getUserEntraGroups,
  getUserOwnedEntraGroups,
  getEntraGroupDetailsBatch,
  testGraphApiAccess,
  searchEntraIdPrincipals,
  exchangeTokenForGraphAccess,
  entraIdPrincipalFeatureEnabled,
};
