import express, { Request, Response } from 'express';
import assert from 'node:assert';
import logger from '../utils/logger';
import { createRateLimit } from '../utils/rateLimit';
import requireNIP98Auth from '../middleware/requireNIP98Auth';
import requireAdminAuth from '../middleware/requireAdminAuth';
import { ErrorBody, NIP98AuthenticatedRequest } from './types';
import { isPotentiallyPubkey, isValidNpub } from '../utils/nostr';
import config from '../config';
import { features } from '../config/features';
import RepositoryFactory from '../database/RepositoryFactory';
import { Account } from '../models/account';
import { AccountSubscription, DEFAULT_SUBSCRIPTION, expiresAt, extendExpiry } from '../models/accountSubscription';
import { BillingCycle, Entitlements, Tier } from '../config/types';
import { now } from '../helpers/now';
import validateUsername from './account/validateUsername';
import storePurchaseService, { StorePurchaseError } from '../services/StorePurchaseService';
import { StoreName } from '../services/storeProductCatalog';

// Get repository instances from factory
const accountRepository = RepositoryFactory.getAccountRepository();
const paymentRepository = RepositoryFactory.getPaymentRepository();
const userSettingsRepository = RepositoryFactory.getUserSettingsRepository();
const xPostRepository = RepositoryFactory.getXPostRepository();

const authRateLimit = createRateLimit(
  15 * 60 * 1000, // 15 minutes
  500, // limit each IP to 500 requests per windowMs
  'Too many authenticated requests from this IP, please try again later.'
);

// Key lookup endpoint
const queryAccountRateLimit = createRateLimit(
  1 * 60 * 1000, // 1 minute
  30, // limit each IP to 30 lookup attempts in minute
  'Too many signup attempts from this IP, please try again later.',
);

// List endpoints - moderate limits for administrative use
const listRateLimit = createRateLimit(
  1 * 60 * 1000, // 1 minute
  100, // limit each IP to 100 list requests per minute
  'Too many list requests from this IP, please try again later.',
);

// Signup endpoints - very restrictive to prevent abuse
const signupRateLimit = createRateLimit(
  60 * 60 * 1000, // 1 hour
  20, // limit each IP to 20 signup attempts per hour
  'Too many signup attempts from this IP, please try again later.',
);

const router = express.Router();

// combined middleware to be used for routes requiring
// authenticated user
const authUser = [authRateLimit, requireNIP98Auth];

/**
 * @openapi
 * components:
 *   schemas:
 *     PublicAccount:
 *       type: object
 *       properties:
 *         pubkey:
 *           type: string
 *           description: User's public key
 *         signupDate:
 *           type: number
 *           format: timestamp
 *           description: Account creation date
 *         tier:
 *           type: string
 *           description: User's subscription tier
 *         isActive:
 *           type: boolean
 *           description: Whether the account is active
 *         username:
 *           type: string
 *           nullable: true
 *           description: User's username
 */
interface PublicAccountDto {
  pubkey: string;
  username: string;
  signupDate: number;
  tier: string;
  isActive: boolean;
}

/**
 * @openapi
 * components:
 *   schemas:
 *     Account:
 *       type: object
 *       properties:
 *         pubkey:
 *           type: string
 *           description: User's public key
 *         username:
 *           type: string
 *           nullable: true
 *           description: User's username
 *         signupDate:
 *           type: number
 *           format: timestamp
 *           description: Account creation date
 *         lastLoginDate:
 *           type: number
 *           format: timestamp
 *           nullable: true
 *           description: Last login date
 *         expires:
 *           type: number
 *           format: timestamp
 *           nullable: true
 *           description: Subscription expiry date
 *         isSandbox:
 *           type: boolean
 *           description: Test subscription verified in the Apple sandbox
 *         tier:
 *           $ref: '#/components/schemas/Tier'
 *         entitlements:
 *           $ref: '#/components/schemas/Entitlements'
*/
interface AccountDto {
  isSandbox?: boolean;
  pubkey: string;
  username?: string;
  signupDate: number;
  lastLoginDate?: number;
  expires?: number;
  tier: Tier;
  entitlements: Entitlements;
}

/**
 * @openapi
 * components:
 *   schemas:
 *     AccountList:
 *       type: object
 *       required:
 *         - id
 *         - type
 *         - pubkey
 *         - tier
 *         - created
 *         - modified
 *       properties:
 *         id:
 *           type: string
 *           description: Account ID (same as pubkey)
 *         type:
 *           type: string
 *           enum: [account]
 *           description: Document type
 *         pubkey:
 *           type: string
 *           description: User's public key in hex format
 *         username:
 *           type: string
 *           nullable: true
 *           description: User's username
 *         tier:
 *           type: string
 *           enum: [free, premium, premium_plus]
 *           description: Subscription tier
 *         subscription:
 *           type: object
 *           description: Account subscription details
 *           properties:
 *             isSandbox:
 *               type: boolean
 *         expires:
 *           type: number
 *           format: timestamp
 *           nullable: true
 *           description: Subscription expiry timestamp
 *         created:
 *           type: number
 *           format: timestamp
 *           description: Account creation timestamp
 *         modified:
 *           type: number
 *           format: timestamp
 *           description: Last modification timestamp
 *         lastLoginDate:
 *           type: number
 *           format: timestamp
 *           nullable: true
 *           description: Last login timestamp
 */
interface AccountListDto {
  id: string;
  type: 'account';
  pubkey: string;
  username?: string;
  tier: Tier;
  subscription: AccountSubscription;
  expires?: number;
  created: number;
  modified: number;
  lastLoginDate?: number;
  xConnection: {
    connected: boolean;
    username?: string;
    userId?: string;
  };
  xUsage: {
    totalPosts: number;
    postsLast24h: number;
    lastPosted?: number;
    limit24h?: number;
    remaining24h?: number;
  };
}

/**
 * @openapi
 * components:
 *   schemas:
 *     AddAccountRequest:
 *       type: object
 *       required:
 *         - pubkey
 *       properties:
 *         pubkey:
 *           type: string
 *           description: User's public key
 *         username:
 *           type: string
 *           nullable: true
 *           description: User's username
 *         paymentId:
 *           type: string
 *           nullable: true
 *           description: Payment Id for the premium payment
 */
type AddAccountRequest = Request<{}, any, { pubkey: string, username?: string, paymentId?: string }, any>
type AddAccountResponse = Response<AccountDto | ErrorBody>

type GetAccountRequest = NIP98AuthenticatedRequest;
type GetAccountResponse = Response<AccountDto | ErrorBody>

type ApiResponse<T> = { success: boolean, message?: string, result?: T }

type GetPublicAccountRequest = Request<{ pubkeyOrUsername: string }, any, any, any>

/**
 * @openapi
 * components:
 *   schemas:
 *     ApiResponse:
 *       type: object
 *       required:
 *         - success
 *       properties:
 *         success:
 *           type: boolean
 *           description: Whether the request was successful
 *         message:
 *           type: string
 *           description: Optional message about the response
 *         result:
 *           $ref: '#/components/schemas/PublicAccount'
 */
type GetPublicAccountResponse = Response<ApiResponse<PublicAccountDto> | ErrorBody>

type CheckUsernameRequest = Request<{ username: string }, any, any, any>
type CheckUsernameResponse = Response<ApiResponse<{}> | ErrorBody>

/**
 * @openapi
 * components:
 *   schemas:
 *     UpdateAccountRequest:
 *       type: object
 *       properties:
 *         username:
 *           type: string
 *           nullable: true
 *           description: User's username
 */
type UpdateAccountRequest = NIP98AuthenticatedRequest<{}, any, Pick<Account, 'username'>, any>
type UpdateAccountResponse = Response<AccountDto | ErrorBody>

const toAccountDto = ({ pubkey, username, created, tier, expires, subscription, lastLoginDate }: Account): AccountDto => ({
  pubkey,
  username,
  signupDate: created,
  lastLoginDate,
  tier,
  expires,
  isSandbox: subscription?.isSandbox,
  entitlements: expires && expires <= now() ? DEFAULT_SUBSCRIPTION.entitlements : subscription?.entitlements,
});

/**
 * @openapi
 * components:
 *   schemas:
 *     Feature:
 *       type: string
 *       description: Subscription feature
 *       enum:
 *         - BASIC_WEBPUSH
 *         - COMMUNITY_SUPPORT
 *         - USERNAME
 *         - NEWSLETTER
 *         - STORAGE_1GB
 *         - STORAGE_5GB
 *         - STORAGE_50GB
 *         - DUAL_POST_X_10
 *         - ANALYTICS
 *         - CLOUD_BACKUP_COMING_SOON
 *         - MEMOS
 *         - YOUTUBE
 *         - EXTRA_BACKUP_FEATURES
 *     FeatureWithLabel:
 *       type: object
 *       required:  # List the required properties here
 *         - key
 *       properties:
 *         key:
 *           $ref: '#/components/schemas/Feature'
 *         label:
 *           type: string
 *           description: Human-readable description of the feature
 *     Price:
 *       type: object
 *       properties:
 *         priceCents:
 *           type: integer
 *           description: Price in cents
 *         currency:
 *           type: string
 *           description: Currency code (e.g., USD)
 *     BillingCycle:
 *       type: string
 *       enum: [monthly, quarterly, yearly]
 *     Pricing:
 *       type: object
 *       properties:
 *         monthly:
 *           $ref: '#/components/schemas/Price'
 *         quarterly:
 *           $ref: '#/components/schemas/Price'
 *         yearly:
 *           $ref: '#/components/schemas/Price'
 *     Entitlements:
 *       type: object
 *       properties:
 *         notificationsPerDay:
 *           type: integer
 *         features:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/FeatureWithLabel'
 *     Tier:
 *       type: string
 *       enum: [free, basic, premium, premium_plus]
 *     TierDetails:
 *       type: object
 *       required:
 *         - tier
 *         - name
 *         - pricing
 *         - entitlements
 *       properties:
 *         tier:
 *           $ref: '#/components/schemas/Tier'
 *         name:
 *           type: string
 *         pricing:
 *           $ref: '#/components/schemas/Pricing'
 *         entitlements:
 *           $ref: '#/components/schemas/Entitlements'
 *
 * /account/tiers:
 *   get:
 *     operationId: "GetTiers"
 *     summary: Get available subscription tiers
 *     description: Retrieve all available subscription tiers and their details
 *     tags:
 *       - Account
 *     responses:
 *       '200':
 *         description: List of subscription tiers
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               additionalProperties:
 *                 $ref: '#/components/schemas/TierDetails'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/tiers', (req: Request, res: Response) => {
  try {

    // Map features to include human-readable labels
    const tiersWithLabels = Object.fromEntries(
      Object.entries(config.tiers)
        .filter(([tierKey]) => tierKey !== 'free')
        .map(([tierKey, tierValue]) => [
          tierKey,
          {
            ...tierValue,
            entitlements: {
              ...tierValue.entitlements,
              features: tierValue.entitlements.features.map((feature) => ({
                key: feature,
                label: features[feature].label,
              })),
            },
          },
        ])
    );
    return res.status(200).json(tiersWithLabels);
  } catch (error: any) {
    logger.error(`Error getting tiers: ${error.message}`);
    return res.status(500).json({ error: 'Failed to get tiers' });
  }
});

/**
 * @openapi
 * /account:
 *   post:
 *     operationId: "AddAccount"
 *     summary: Create a new account
 *     description: Register a new user account
 *     tags:
 *       - Account
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AddAccountRequest'
 *     responses:
 *       '201':
 *         description: Account created successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Account'
 *       '400':
 *         description: Invalid request
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '409':
 *         description: Account already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/', signupRateLimit, async (req: AddAccountRequest, res: AddAccountResponse) => {
  try {
    console.log('Received signup request:', req.body);

    const { pubkey, username, paymentId } = req.body;

    console.log(`Received signup request for pubkey: ${pubkey}, username: ${username}, paymentId: ${paymentId}`);

    if (!pubkey) {
      return res.status(400).json({ error: 'Public key is required' });
    }

    const trimmedUsername = username?.trim();
    if (trimmedUsername) {
      const usernameError = validateUsername(trimmedUsername);
      if (usernameError) {
        return res.status(400).json({ error: usernameError });
      }
      
      const existingAccountByUsername = await accountRepository.getByUsername(trimmedUsername);
      if (existingAccountByUsername) {
        return res.status(409).json({ error: 'Username is already taken' });
      }
    }

    // Check if user already exists
    const existingAccount = await accountRepository.getByPubkey(pubkey);

    if (existingAccount) {
      return res.status(409).json({ error: 'Account already exists' });
    }

    let subscription: AccountSubscription = DEFAULT_SUBSCRIPTION;

    if (paymentId) {
      const payment = await paymentRepository.get(paymentId, pubkey);

      console.log(`Payment found for ID: ${paymentId}`, payment);

      if (!payment) {
        console.log(`No payment found for ID: ${paymentId}`);
        return res.status(400).json({ error: 'No such payment' });
      }

      if (payment.pubkey !== pubkey) {
        return res.status(400).json({ error: 'Payment is for different pubkey' });
      }

      if (payment.paymentType === 'app-store' || payment.paymentType === 'play-store') {
        return res.status(400).json({ error: 'Store purchases must be verified with the store' });
      }

      if ((payment.purpose || 'subscription') !== 'subscription') {
        return res.status(400).json({ error: 'Payment is not a subscription payment' });
      }

      // Create or update user account with subscription
      const tierDetails = config.tiers[payment.tier as Tier];

      subscription = {
        tier: payment.tier,
        billingCycle: payment.billingCycle,
        price: {
          priceCents: payment.priceCents,
          currency: 'USD',
        },
        entitlements: tierDetails.entitlements,
      };

      console.log(`Creating account with subscription:`, subscription);
    }

    const ts = now();

    const canHaveUsername = subscription.entitlements.features.includes('USERNAME');

    const account: Account = {
      id: `account-${pubkey}`,
      type: 'account',
      pubkey,
      username: canHaveUsername ? trimmedUsername : undefined,
      created: ts,
      modified: ts,
      tier: subscription.tier,
      subscription,
      expires: expiresAt(subscription.billingCycle),
    };

    console.log(`Creating account:`, account);

    await accountRepository.create(account);

    logger.info(`New account signup: ${pubkey.substring(0, 16)}... with username: ${username || 'none'}`);

    return res.status(201).json(toAccountDto(account));
  } catch (error: any) {
    logger.error(`Error during signup: ${error.message}`);
    return res.status(500).json({ error: 'Failed to register user' });
  }
});

/**
 * @openapi
 * components:
 *   schemas:
 *     RenewSubscriptionRequest:
 *       type: object
 *       required:
 *         - paymentId
 *       properties:
 *         paymentId:
 *           type: string
 *           description: Payment ID for the renewal payment
 */
type RenewSubscriptionRequest = NIP98AuthenticatedRequest<{}, any, { paymentId: string }, any>
type RenewSubscriptionResponse = Response<AccountDto | ErrorBody>

/**
 * @openapi
 * /account/renew:
 *   post:
 *     operationId: "RenewSubscription"
 *     summary: Renew or extend subscription
 *     description: |
 *       Renew or extend an existing user's subscription using a paid invoice.
 *       If the subscription hasn't expired yet, the new period is added to the existing expiry.
 *       If it has expired, the subscription starts fresh from now.
 *       Requires NIP-98 authentication.
 *     tags:
 *       - Account
 *     security:
 *       - NIP98Auth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RenewSubscriptionRequest'
 *     responses:
 *       '200':
 *         description: Subscription renewed successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Account'
 *       '400':
 *         description: Invalid request or payment not found/not paid
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '401':
 *         description: Unauthorized - NIP-98 authentication required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Account not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/renew', authUser, async (req: RenewSubscriptionRequest, res: RenewSubscriptionResponse) => {
  try {
    const pubkey = req.authenticatedPubkey;
    assert(pubkey, "Pubkey should be present for authenticated user");

    const { paymentId } = req.body;

    if (!paymentId) {
      return res.status(400).json({ error: 'Payment ID is required' });
    }

    // Get the account
    const account = await accountRepository.getByPubkey(pubkey);
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Get and validate payment
    const payment = await paymentRepository.get(paymentId, pubkey);

    if (!payment) {
      return res.status(400).json({ error: 'Payment not found' });
    }

    if (payment.pubkey !== pubkey) {
      return res.status(400).json({ error: 'Payment is for different pubkey' });
    }

    if (payment.paymentType === 'app-store' || payment.paymentType === 'play-store') {
      return res.status(400).json({ error: 'Store purchases must be verified with the store' });
    }

    if ((payment.purpose || 'subscription') !== 'subscription') {
      return res.status(400).json({ error: 'Payment is not a subscription payment' });
    }

    if (!payment.isPaid) {
      return res.status(400).json({ error: 'Payment has not been completed' });
    }

    // Get tier details
    const tierDetails = config.tiers[payment.tier as Tier];
    if (!tierDetails) {
      return res.status(400).json({ error: 'Invalid tier in payment' });
    }

    // Calculate new expiry date (extends if not expired, otherwise starts fresh)
    const wasSandbox = account.subscription?.isSandbox;
    const newExpiry = extendExpiry(wasSandbox ? undefined : account.expires, payment.billingCycle as BillingCycle);

    // Build new subscription
    const subscription: AccountSubscription = {
      tier: payment.tier,
      billingCycle: payment.billingCycle as BillingCycle,
      price: {
        priceCents: payment.priceCents,
        currency: 'USD',
      },
      entitlements: tierDetails.entitlements,
    };

    // Determine if tier should be upgraded
    // premium_plus > premium > basic > free
    const tierPriority: Record<Tier, number> = {
      'free': 0,
      'basic': 1,
      'premium': 2,
      'premium_plus': 3,
    };

    const paymentTier = payment.tier as Tier;
    const currentTier = wasSandbox ? 'free' : account.tier as Tier;
    const newTier: Tier = tierPriority[paymentTier] >= tierPriority[currentTier]
      ? paymentTier
      : currentTier;

    // Update the account
    const ts = now();
    const updatedAccount = await accountRepository.update({
      ...account,
      tier: newTier,
      subscription,
      expires: newExpiry,
      modified: ts,
    });

    logger.info(`Subscription renewed for ${pubkey.substring(0, 16)}..., tier: ${newTier}, expires: ${new Date(newExpiry).toISOString()}`);

    return res.status(200).json(toAccountDto(updatedAccount));
  } catch (error: any) {
    logger.error(`Error renewing subscription: ${error.message}`);
    return res.status(500).json({ error: 'Failed to renew subscription' });
  }
});

/**
 * @openapi
 * components:
 *   schemas:
 *     VerifyStorePurchaseRequest:
 *       type: object
 *       required:
 *         - purchaseToken
 *         - pubkey
 *         - store
 *       properties:
 *         purchaseToken:
 *           type: string
 *           description: StoreKit 2 JWS / transaction id (App Store) or purchase token (Play)
 *         pubkey:
 *           type: string
 *           description: User's public key in hex format
 *         store:
 *           type: string
 *           enum: [app-store, play-store]
 *         productId:
 *           type: string
 *           description: Store product id (required for Play Store)
 *         username:
 *           type: string
 *           nullable: true
 *           description: Optional username to claim on first upgrade
 *         jwsRepresentation:
 *           type: string
 *           description: Optional explicit App Store JWS (preferred over raw transaction id)
 *     VerifyStorePurchaseResponse:
 *       type: object
 *       properties:
 *         success:
 *           type: boolean
 *         isSandbox:
 *           type: boolean
 *           description: Verified transaction environment, independent of the effective account plan
 *         alreadyProcessed:
 *           type: boolean
 *         paymentId:
 *           type: string
 *         store:
 *           type: string
 *         productId:
 *           type: string
 *         transactionId:
 *           type: string
 *         account:
 *           $ref: '#/components/schemas/Account'
 */
interface VerifyStorePurchaseBody {
  purchaseToken: string;
  pubkey: string;
  store: StoreName;
  productId?: string;
  username?: string | null;
  jwsRepresentation?: string;
}

/**
 * @openapi
 * /account/verify-store-purchase:
 *   post:
 *     operationId: "VerifyStorePurchase"
 *     summary: Verify native store purchase and activate subscription
 *     description: |
 *       Verifies an App Store (StoreKit 2) or Google Play purchase token with the platform,
 *       creates a paid payment record, and creates or extends the user's subscription.
 *       App Store purchases require NIP-98 authentication matching the pubkey. Idempotent on store transaction id.
 *     tags:
 *       - Account
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/VerifyStorePurchaseRequest'
 *     responses:
 *       '200':
 *         description: Purchase verified and subscription activated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VerifyStorePurchaseResponse'
 *       '400':
 *         description: Invalid request or verification failed
 *       '409':
 *         description: Username conflict or transaction linked to another account
 *       '503':
 *         description: Store verification is not configured
 *       '500':
 *         description: Server error
 */
router.post(
  '/verify-store-purchase',
  signupRateLimit,
  (req, res, next) => req.body?.store === 'app-store' ? requireNIP98Auth(req, res, next) : next(),
  async (req: NIP98AuthenticatedRequest<{}, unknown, VerifyStorePurchaseBody>, res: Response) => {
    try {
      const { purchaseToken, pubkey, store, productId, username, jwsRepresentation } = req.body || {};

      if (!purchaseToken || !pubkey || !store) {
        return res.status(400).json({
          error: 'purchaseToken, pubkey, and store are required',
        });
      }

      if (store === 'app-store' && req.authenticatedPubkey !== pubkey) {
        return res.status(403).json({ error: 'Purchase account does not match signer' });
      }

      const result = await storePurchaseService.verifyAndActivate({
        purchaseToken,
        pubkey,
        store,
        productId,
        username,
        jwsRepresentation,
      });

      return res.status(200).json({
        success: true,
        alreadyProcessed: result.alreadyProcessed,
        isSandbox: result.isSandbox,
        paymentId: result.paymentId,
        store: result.store,
        productId: result.productId,
        transactionId: result.transactionId,
        account: toAccountDto(result.account),
      });
    } catch (error: unknown) {
      if (error instanceof StorePurchaseError) {
        logger.warn(`Store purchase verification rejected: ${error.message}`);
        return res.status(error.statusCode).json({ error: error.message });
      }

      const message = error instanceof Error ? error.message : 'Failed to verify store purchase';
      logger.error(`Error verifying store purchase: ${message}`);
      return res.status(400).json({ error: 'Store verification failed' });
    }
  }
);

/**
 * @openapi
 * components:
 *   schemas:
 *     SubscriptionHistoryItem:
 *       type: object
 *       properties:
 *         paymentId:
 *           type: string
 *           description: Payment ID associated with this subscription event
 *         isSandbox:
 *           type: boolean
 *         tier:
 *           type: string
 *           enum: [free, basic, premium, premium_plus]
 *           description: Subscription tier
 *         billingCycle:
 *           type: string
 *           enum: [monthly, quarterly, yearly]
 *           description: Billing cycle
 *         priceCents:
 *           type: number
 *           description: Price paid in USD cents
 *         amountSats:
 *           type: number
 *           description: Amount paid in satoshis
 *         purchaseDate:
 *           type: number
 *           format: timestamp
 *           description: When the subscription was purchased/renewed
 */
interface SubscriptionHistoryItemDto {
  isSandbox?: boolean;
  paymentId: string;
  tier: Tier;
  billingCycle: string;
  priceCents: number;
  amountSats: number;
  purchaseDate: number;
}

/**
 * @openapi
 * /account/subscription-history:
 *   get:
 *     operationId: "GetSubscriptionHistory"
 *     summary: Get authenticated user's subscription history
 *     description: |
 *       Retrieve the subscription purchase/renewal history for the authenticated user.
 *       Includes verified test subscriptions marked isSandbox.
 *       Requires NIP-98 authentication.
 *     tags:
 *       - Account
 *     security:
 *       - NIP98Auth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 50
 *         description: Maximum number of records to return
 *     responses:
 *       '200':
 *         description: Subscription history retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/SubscriptionHistoryItem'
 *       '401':
 *         description: Unauthorized - NIP-98 authentication required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/subscription-history', authUser, async (req: NIP98AuthenticatedRequest, res: Response) => {
  try {
    const pubkey = req.authenticatedPubkey;
    assert(pubkey, "Pubkey should be present for authenticated user");

    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

    // Include verified sandbox events in personal history, separate from sales.
    const payments = await paymentRepository.getPaymentsByPubkey(pubkey, limit);

    const subscriptionHistory: SubscriptionHistoryItemDto[] = payments
      .filter(payment => (payment.purpose || 'subscription') === 'subscription' &&
        (payment.isSandbox || (payment.isPaid && payment.paid)))
      .map(payment => ({
        isSandbox: payment.isSandbox,
        paymentId: payment.id,
        tier: payment.tier as Tier,
        billingCycle: payment.billingCycle,
        priceCents: payment.priceCents,
        amountSats: payment.lnAmountSat,
        purchaseDate: payment.paid ?? payment.created,
      }));

    logger.info(`Retrieved ${subscriptionHistory.length} subscription history items for user ${pubkey.substring(0, 16)}...`);

    return res.status(200).json(subscriptionHistory);
  } catch (error: any) {
    logger.error(`Error getting subscription history: ${error.message}`);
    return res.status(500).json({ error: 'Failed to get subscription history' });
  }
});

/**
 * @openapi
 * /account/check/{username}:
 *   get:
 *     operationId: "CheckUsername"
 *     summary: Check username can be used
 *     description: Checks the given username is correct and is not taken
 *     tags:
 *       - Account
 *     parameters:
 *       - name: username
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: Username
 *     responses:
 *       '200':
 *         description: Check result
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApiResponse'
 *       '400':
 *         description: Invalid request
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/check/:username', queryAccountRateLimit, async (req: CheckUsernameRequest, res: CheckUsernameResponse) => {
  const username = req.params.username?.trim();

  if (!username) {
    return res.status(200).json({ success: false, error: 'Public key or username is required' });
  }

  const usernameError = validateUsername(username);
  if (usernameError) {
    return res.status(200).json({ success: false, message: usernameError });
  }

  const account = await accountRepository.getByUsername(username);

  if (account) {
    return res.status(200).json({ success: false, message: 'Username is taken' });
  }

  return res.status(200).json({ success: true });
});

/**
 * @openapi
 * /account/list:
 *   get:
 *     operationId: "ListAccounts"
 *     summary: List all accounts (Admin only)
 *     description: Get a list of all account records (requires admin authentication)
 *     tags: [Account]
 *     security:
 *       - NIP98Auth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 1000
 *           default: 100
 *         description: Maximum number of accounts to return
 *     responses:
 *       200:
 *         description: List of accounts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/AccountList'
 *       401:
 *         description: Unauthorized - NIP-98 authentication required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       403:
 *         description: Forbidden - Admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/list', requireAdminAuth, async (req: NIP98AuthenticatedRequest, res: Response) => {
  try {
    console.log('Account list endpoint reached with auth:', req.authenticatedPubkey);
    const limit = parseInt(req.query.limit as string) || 100;
    const xMaxPostsPer24h = Math.max(0, parseInt(process.env.X_MAX_POSTS_PER_24H || '12', 10) || 12);
    
    // Validate limit
    if (limit < 1 || limit > 1000) {
      return res.status(400).json({ error: 'Limit must be between 1 and 1000' });
    }

    const accounts = await accountRepository.getAllAccounts(limit);
    const pubkeys = accounts.map((account) => account.pubkey);
    const [xAccountSummaries, xUsageSummaries] = await Promise.all([
      userSettingsRepository.getXAccountSummaries(pubkeys),
      xPostRepository.getUsageSummaries(pubkeys),
    ]);

    // Convert accounts to DTOs
    const accountDtos = accounts.map((account) => toAccountListDto(
      account,
      xAccountSummaries[account.pubkey],
      xUsageSummaries[account.pubkey],
      xMaxPostsPer24h,
    ));

    logger.info(`Retrieved ${accountDtos.length} accounts for authenticated user ${req.authenticatedPubkey?.substring(0, 16)}...`);

    return res.json(accountDtos);
  } catch (error) {
    logger.error('Error retrieving accounts:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /account/{pubkeyOrUsername}:
 *   get:
 *     operationId: "GetPublicAccount"
 *     summary: Get public account information
 *     description: Retrieve public information about a user account
 *     tags:
 *       - Account
 *     parameters:
 *       - name: pubkeyOrUsername
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: User's public key in pubkey format or a username
 *     responses:
 *       '200':
 *         description: Public account information retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApiResponse'
 *       '400':
 *         description: Invalid request
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/:pubkeyOrUsername', queryAccountRateLimit, async (req: GetPublicAccountRequest, res: GetPublicAccountResponse) => {
  try {
    console.log('PubkeyOrUsername endpoint reached with param:', req.params.pubkeyOrUsername);
    const needle = req.params.pubkeyOrUsername;

    if (!needle) {
      return res.status(400).json({ error: 'Public key or username is required' });
    }

    let account: Account | null;
    if (isPotentiallyPubkey(needle)) {
      account = await accountRepository.getByPubkey(needle);
    } else {
      account = await accountRepository.getByUsername(needle);
    }

    if (!account) {
      return res.status(200).json({ success: false, message: 'User not found' });
    }

    // Public profile information
    const publicProfile: PublicAccountDto = {
      username: account.username!,
      pubkey: account.pubkey,
      signupDate: account.created,
      tier: account.tier,
      isActive: !account.expires || account.expires > now(),
    };

    return res.status(200).json({
      success: true,
      result: publicProfile,
    });
  } catch (error: any) {
    logger.error(`Error getting user profile: ${error.message}`);
    return res.status(500).json({ error: 'Failed to get user profile' });
  }
});

/**
 * @openapi
 * /account:
 *   get:
 *     operationId: "GetAccount"
 *     summary: Get authenticated user's account
 *     description: Retrieve the authenticated user's account information
 *     tags:
 *       - Account
 *     security:
 *       - NIP98Auth: []
 *     responses:
 *       '200':
 *         description: Account information retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Account'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Account not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/', authUser, async (req: GetAccountRequest, res: GetAccountResponse) => {
  try {
    const pubkey = req.authenticatedPubkey;
    assert(pubkey, "Pubkey should be present for authenticated user");

    console.log(`Getting account for authenticated user: ${pubkey}`);

    const account = await accountRepository.getByPubkey(pubkey);
    if (!account) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    return res.json(toAccountDto(account));

  } catch (error: any) {
    logger.error(`Get profile error for ${req.authenticatedPubkey || 'unknown'}: ${error.message}`);
    return res.status(500).json({ error: 'Failed to get account information' });
  }
});

/**
 * @openapi
 * /account:
 *   put:
 *     operationId: "UpdateAccount"
 *     summary: Update authenticated user's account
 *     description: Update the authenticated user's account information
 *     tags:
 *       - Account
 *     security:
 *       - NIP98Auth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateAccountRequest'
 *     responses:
 *       '200':
 *         description: Account updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Account'
 *       '401':
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Account not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '409':
 *         description: Username already taken
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '429':
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/', authUser, async (req: UpdateAccountRequest, res: UpdateAccountResponse) => {
  try {
    const pubkey = req.authenticatedPubkey;
    assert(pubkey, "Pubkey should be present for authenticated user");

    const { username } = req.body;

    // Get current account
    const currentAccount = await accountRepository.getByPubkey(pubkey);
    if (!currentAccount) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Validate username if provided
    if (username !== undefined && username !== null) {
      const trimmedUsername = username.trim();
      
      if (trimmedUsername) {
        const usernameError = validateUsername(trimmedUsername);
        if (usernameError) {
          return res.status(400).json({ error: usernameError });
        }
        
        // Check if username is taken by someone else
        const existingAccountByUsername = await accountRepository.getByUsername(trimmedUsername);
        if (existingAccountByUsername && existingAccountByUsername.pubkey !== pubkey) {
          return res.status(409).json({ error: 'Username is already taken' });
        }
      }
    }

    try {
      // Update account with new data
      const updatedAccount = await accountRepository.update({
        ...currentAccount,
        username: username ?? currentAccount.username,
      });

      return res.json(toAccountDto(updatedAccount));
    } catch (error: any) {
      if (error.message === 'Username is already taken') {
        return res.status(409).json({ error: 'Username is already taken' });
      }
      throw error;
    }

  } catch (error: any) {
    logger.error(`Update account error for ${req.authenticatedPubkey || 'unknown'}: ${error.message}`);
    return res.status(500).json({ error: 'Failed to update account information' });
  }
});

/**
 * @openapi
 * /account/{pubkey}/extend:
 *   post:
 *     operationId: "ExtendSubscription"
 *     summary: Extend a user's subscription (admin only)
 *     description: >
 *       Extends the current subscription of a user by a specified duration.
 *       The tier is preserved (Premium stays Premium, Premium+ stays Premium+).
 *       No invoice is created. Only accessible to admin public keys.
 *     tags:
 *       - Account
 *       - Admin
 *     security:
 *       - NIP98Auth: []
 *     parameters:
 *       - name: pubkey
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The public key of the account to extend
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               months:
 *                 type: number
 *                 description: Number of months to extend (1)
 *               weeks:
 *                 type: number
 *                 description: Number of weeks to extend (1)
 *     responses:
 *       '200':
 *         description: Subscription extended successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 newExpires:
 *                   type: number
 *       '400':
 *         description: Invalid request
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '403':
 *         description: Admin access required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '404':
 *         description: Account not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       '500':
 *         description: Internal server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/:pubkey/extend', requireAdminAuth, async (req: NIP98AuthenticatedRequest, res: Response) => {
  try {
    const { pubkey } = req.params;
    const { months, weeks } = req.body;

    if (!pubkey || !isPotentiallyPubkey(pubkey)) {
      return res.status(400).json({ error: 'Valid pubkey is required' });
    }

    // Validate that exactly one duration type is provided
    if ((!months && !weeks) || (months && weeks)) {
      return res.status(400).json({ error: 'Specify either months or weeks, not both' });
    }

    if (months !== undefined && months !== 1) {
      return res.status(400).json({ error: 'months must be 1' });
    }

    if (weeks !== undefined && weeks !== 1) {
      return res.status(400).json({ error: 'weeks must be 1' });
    }

    // Get the account
    const account = await accountRepository.getByPubkey(pubkey);
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    if (account.subscription?.isSandbox) {
      return res.status(400).json({ error: 'Test subscriptions follow the App Store expiry' });
    }

    // Only extend paid tiers
    if (account.tier === 'free') {
      return res.status(400).json({ error: 'Cannot extend a free tier subscription' });
    }

    // Calculate extension duration
    const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const ONE_MONTH_MS = 31 * 24 * 60 * 60 * 1000;
    const duration = months ? ONE_MONTH_MS : ONE_WEEK_MS;

    // Calculate new expiry: extend from current expiry if still active, otherwise from now
    const currentTime = now();
    const newExpires = (account.expires && account.expires > currentTime)
      ? account.expires + duration
      : currentTime + duration;

    // Update the account, preserving the current tier and subscription details
    const updatedAccount = await accountRepository.update({
      ...account,
      expires: newExpires,
      modified: now(),
    });

    const durationLabel = months ? '1 month' : '1 week';
    logger.info(`Admin extended subscription for ${pubkey.substring(0, 16)}... by ${durationLabel}, new expires: ${new Date(newExpires).toISOString()}`);

    return res.status(200).json({
      success: true,
      message: `Subscription extended by ${durationLabel}`,
      newExpires: updatedAccount.expires,
    });
  } catch (error: any) {
    logger.error(`Error extending subscription: ${error.message}`);
    return res.status(500).json({ error: 'Failed to extend subscription' });
  }
});

// Helper function to convert Account to AccountListDto
const toAccountListDto = (
  account: Account,
  xConnection?: { connected: boolean; username?: string; userId?: string },
  xUsage?: { totalPosts: number; postsLast24h: number; lastPosted?: number },
  xMaxPostsPer24h = 0,
): AccountListDto => ({
  id: account.id,
  type: account.type as 'account',
  pubkey: account.pubkey,
  username: account.username,
  tier: account.tier,
  subscription: account.subscription,
  expires: account.expires,
  created: account.created,
  modified: account.modified,
  lastLoginDate: account.lastLoginDate,
  xConnection: {
    connected: xConnection?.connected ?? false,
    username: xConnection?.username,
    userId: xConnection?.userId,
  },
  xUsage: {
    totalPosts: xUsage?.totalPosts ?? 0,
    postsLast24h: xUsage?.postsLast24h ?? 0,
    lastPosted: xUsage?.lastPosted,
    limit24h: xMaxPostsPer24h > 0 ? xMaxPostsPer24h : undefined,
    remaining24h: xMaxPostsPer24h > 0 ? Math.max(0, xMaxPostsPer24h - (xUsage?.postsLast24h ?? 0)) : undefined,
  },
});

export default router; 