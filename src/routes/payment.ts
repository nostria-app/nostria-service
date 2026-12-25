import express, { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger';
import { createRateLimit } from '../utils/rateLimit';
import { ErrorBody, NIP98AuthenticatedRequest } from './types';
import lightningService from '../services/LightningService';
import { Tier, BillingCycle } from '../config/types';
import RepositoryFactory from '../database/RepositoryFactory';
import config from '../config';
import { INVOICE_TTL, Payment, PaymentBillingCycle } from '../models/payment';
import { now } from '../helpers/now';
import requireNIP98Auth from '../middleware/requireNIP98Auth';
import requireAdminAuth from '../middleware/requireAdminAuth';
import GrokService from '../services/GrokService';

// Get repository instance from factory
const paymentRepository = RepositoryFactory.getPaymentRepository();
const grokService = new GrokService();

const paymentRateLimit = createRateLimit(
  1 * 60 * 1000, // 1 minute
  30, // limit each IP to 30 payment requests per minute
  'Too many payment requests from this IP, please try again later.'
);

const router = express.Router();

type PaymentStatus = 'pending' | 'expired' | 'paid' | 'sandbox';

function paymentStatus(payment: Payment): PaymentStatus {
  if (payment.isSandbox) return 'sandbox';
  if (payment.isPaid) return 'paid';
  return payment.expires < now() ? 'expired' : 'pending';
}

/**
 * @openapi
 * components:
 *   schemas:
 *     CreatePaymentRequest:
 *       type: object
 *       required:
 *         - tierName
 *         - billingCycle
 *         - pubkey
 *       properties:
 *         tierName:
 *           type: string
 *           enum: [free, basic, premium, premium_plus]
 *           description: Subscription tier name
 *         billingCycle:
 *           type: string
 *           enum: [monthly, quarterly, yearly]
 *           description: Billing cycle
 *         pubkey:
 *           type: string
 *           description: User's public key in hex format (64 lowercase hex chars, not npub)
 */
interface CreatePaymentRequest {
  tierName: Tier;
  billingCycle: BillingCycle;
  pubkey: string; // hex format
}

/**
 * @openapi
 * components:
 *   schemas:
 *     Payment:
 *       type: object
 *       required:
 *         - id
 *         - type
 *         - paymentType
 *         - lnHash
 *         - lnInvoice
 *         - lnAmountSat
 *         - tier
 *         - billingCycle
 *         - priceCents
 *         - pubkey
 *         - isPaid
 *         - expires
 *         - status
 *         - created
 *         - modified
 *       properties:
 *         id:
 *           type: string
 *           description: Payment ID
 *         type:
 *           type: string
 *           enum: [payment]
 *           description: Document type
 *         paymentType:
 *           type: string
 *           enum: [ln, app-store, play-store]
 *           description: Payment type (Lightning, App Store, or Play Store)
 *         lnHash:
 *           type: string
 *           description: Lightning payment hash
 *         lnInvoice:
 *           type: string
 *           description: Lightning Network invoice
 *         lnAmountSat:
 *           type: number
 *           description: Lightning amount in satoshis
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
 *           description: Price in cents (USD)
 *         pubkey:
 *           type: string
 *           description: User's public key in hex format
 *         isSandbox:
 *           type: boolean
 *         isPaid:
 *           type: boolean
 *           description: Whether the payment has been completed
 *         paid:
 *           type: number
 *           format: timestamp
 *           description: Timestamp when payment was completed (optional)
 *           nullable: true
 *         expires:
 *           type: number
 *           format: timestamp
 *           description: Payment expiry timestamp
 *         status:
 *           type: string
 *           enum: [pending, expired, paid, sandbox]
 *           description: Calculated payment status
 *         created:
 *           type: number
 *           format: timestamp
 *           description: Creation timestamp
 *         modified:
 *           type: number
 *           format: timestamp
 *           description: Last modification timestamp
 */
interface PaymentDto {
  isSandbox?: boolean;
  id: string;
  type: 'payment';
  paymentType: 'ln' | 'app-store' | 'play-store';
  lnHash: string;
  lnInvoice: string;
  lnAmountSat: number;
  tier: Tier;
  billingCycle: PaymentBillingCycle;
  priceCents: number;
  pubkey: string;
  isPaid: boolean;
  paid?: number;
  expires: number;
  status: PaymentStatus;
  created: number;
  modified: number;
  storeTransactionId?: string;
  storeOriginalTransactionId?: string;
  storeProductId?: string;
}

type CreatePaymentRequestType = Request<{}, any, CreatePaymentRequest, any>;
type CreatePaymentResponseType = Response<PaymentDto | ErrorBody>;

type GetPaymentRequest = Request<{ pubkey: string, paymentId: string }, any, any, any>;
type GetPaymentResponse = Response<PaymentDto | ErrorBody>;

const toPaymentDto = (payment: Payment, status: PaymentStatus): PaymentDto => ({
  id: payment.id,
  type: payment.type,
  paymentType: payment.paymentType,
  lnHash: payment.lnHash,
  lnInvoice: payment.lnInvoice,
  lnAmountSat: payment.lnAmountSat,
  tier: payment.tier,
  billingCycle: payment.billingCycle,
  priceCents: payment.priceCents,
  pubkey: payment.pubkey,
  isSandbox: payment.isSandbox,
  isPaid: payment.isPaid,
  paid: payment.paid,
  expires: payment.expires,
  status,
  created: payment.created,
  modified: payment.modified,
  storeTransactionId: payment.storeTransactionId,
  storeOriginalTransactionId: payment.storeOriginalTransactionId,
  storeProductId: payment.storeProductId,
});

/**
 * @openapi
 * /payment:
 *   post:
 *     operationId: "CreatePayment"
 *     summary: Create a new payment invoice
 *     description: Creates a Lightning invoice for payment processing
 *     tags: [Payment]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreatePaymentRequest'
 *     responses:
 *       200:
 *         description: Payment invoice created successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Payment'
 *       400:
 *         description: Bad request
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
router.post('/', paymentRateLimit, async (req: CreatePaymentRequestType, res: CreatePaymentResponseType) => {
  try {
    const { tierName, billingCycle, pubkey } = req.body;

    // Validate tier
    if (!config.tiers[tierName]) {
      return res.status(400).json({ error: 'Invalid tier name' });
    }

    // Validate billing cycle
    if (!['monthly', 'quarterly', 'yearly'].includes(billingCycle)) {
      return res.status(400).json({ error: 'Invalid billing cycle' });
    }

    // Validate pubkey format (basic npub check)
    if (pubkey.startsWith('npub')) {
      return res.status(400).json({ error: 'Invalid pubkey format. Must be hex format' });
    }

    // Get USD to BTC rate using LightningService
    let usdRate = await lightningService.getUsdBtcRate();

    if (!usdRate || typeof usdRate !== 'number') {
      logger.error('Invalid rate data received:', usdRate);
      return res.status(500).json({ error: 'Invalid exchange rate data' });
    }

    const priceCents = config.tiers[tierName]?.pricing?.[billingCycle]?.priceCents;

    if (priceCents === undefined) {
      return res.status(400).json({ error: 'Invalid tier or billing cycle' });
    }

    // Convert USD cents to satoshis
    const usdAmount = priceCents / 100; // Convert cents to dollars
    const satoshis = Math.round((usdAmount / usdRate) * 100000000); // Convert to satoshis

    // Generate unique invoice ID
    const invoiceId = uuidv4();

    // Create Lightning invoice using LightningService
    const invoiceData = await lightningService.createInvoice(satoshis, invoiceId, 'NostriaPremium');

    const invoice = invoiceData.serialized;
    const hash = invoiceData.paymentHash;
    const amountSat = invoiceData.amountSat;

    if (!invoice || !hash || !amountSat) {
      logger.error('Invalid invoice data received:', invoiceData);
      return res.status(500).json({ error: 'Invalid invoice data received' });
    }

    const ts = now();

    // Store invoice in database
    const payment = await paymentRepository.create({
      id: 'payment-' + invoiceId,
      type: 'payment',
      paymentType: 'ln',
      lnHash: hash,
      lnInvoice: invoice,
      lnAmountSat: amountSat,
      purpose: 'subscription',
      tier: tierName,
      billingCycle,
      priceCents,
      pubkey,
      creditNanosUsd: undefined,
      isPaid: false,
      applied: undefined,
      expires: ts + INVOICE_TTL,
      created: ts,
      modified: ts,
    });

    logger.info(`Payment invoice created for ${pubkey}, tier: ${tierName}, amount: ${amountSat} sats`);

    return res.json(toPaymentDto(payment, 'pending'));
  } catch (error) {
    logger.error('Error creating payment invoice:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /payment/{pubkey}/{paymentId}:
 *   get:
 *     operationId: "GetPayment" 
 *     summary: Get payment
 *     description: Get payment by id
 *     tags: [Payment]
 *     parameters:
 *       - in: path
 *         name: pubkey
 *         required: true
 *         schema:
 *           type: string
 *         description: pubkey
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema:
 *           type: string
 *         description: Payment id
 *     responses:
 *       200:
 *         description: Payment status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Payment'
 *       400:
 *         description: Bad request - invoice not found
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
router.get('/:pubkey/:paymentId', paymentRateLimit, async (req: GetPaymentRequest, res: GetPaymentResponse) => {
  try {
    const { paymentId, pubkey } = req.params;

    // Find invoice by hash
    const payment = await paymentRepository.get(paymentId, pubkey);

    console.log('Payment record found:', paymentId, payment);

    if (!payment) {
      return res.status(404).json({ error: 'Payment Record not found' });
    }

    if (payment.isSandbox) {
      return res.json(toPaymentDto(payment, 'sandbox'));
    }

    // Check if already marked as paid
    if (payment.isPaid) {
      if ((payment.purpose || 'subscription') === 'grok_topup' && !payment.applied) {
        await grokService.applyTopUpPayment(payment.id, payment.pubkey);
      }
      return res.json(toPaymentDto(payment, 'paid'));
    }

    if (payment.expires < now()) {
      return res.json(toPaymentDto(payment, 'expired'));
    }

    // Check payment status with LightningService
    let paid = await lightningService.checkPaymentStatus(payment.lnHash);

    console.log('Paid status:', paid);

    if (paid) {
      // Mark invoice as paid
      const ts = now();

      const item = {
        ...payment,
        isPaid: true,
        paid: ts,
        modified: ts,
      };

      console.log('Updating payment status to paid:', item);

      const updatedPayment = await paymentRepository.update(item);

      if ((payment.purpose || 'subscription') === 'grok_topup') {
        await grokService.applyTopUpPayment(payment.id, payment.pubkey);
      }

      logger.info(`Payment completed for ${payment.pubkey}, tier: ${payment.tier}, creating/updating account`);

      return res.json(toPaymentDto(updatedPayment, 'paid'));
    }

    return res.json(toPaymentDto(payment, 'pending'));

  } catch (error) {
    logger.error('Error checking payment status:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @openapi
 * /payment:
 *   get:
 *     operationId: "ListPayments"
 *     summary: List all payments (Admin only)
 *     description: Get a list of all payment records (requires admin authentication)
 *     tags: [Payment]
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
 *         description: Maximum number of payments to return
 *     responses:
 *       200:
 *         description: List of payments retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Payment'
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
router.get('/', requireAdminAuth, async (req: NIP98AuthenticatedRequest, res: Response) => {
  try {
    const limit = parseInt(req.query.limit as string) || 100;
    
    // Validate limit
    if (limit < 1 || limit > 1000) {
      return res.status(400).json({ error: 'Limit must be between 1 and 1000' });
    }

    const payments = await paymentRepository.getAllPayments(limit);

    // Convert payments to DTOs with status calculation
    const paymentDtos = payments.map(payment => {
      return toPaymentDto(payment, paymentStatus(payment));
    });

    logger.info(`Retrieved ${paymentDtos.length} payments for authenticated user ${req.authenticatedPubkey?.substring(0, 16)}...`);

    return res.json(paymentDtos);
  } catch (error) {
    logger.error('Error retrieving payments:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

const authRateLimit = createRateLimit(
  15 * 60 * 1000, // 15 minutes
  500, // limit each IP to 500 requests per windowMs
  'Too many authenticated requests from this IP, please try again later.'
);

// Combined middleware for authenticated user routes
const authUser = [authRateLimit, requireNIP98Auth];

/**
 * @openapi
 * components:
 *   schemas:
 *     PaymentHistoryItem:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           description: Payment ID
 *         tier:
 *           type: string
 *           enum: [free, basic, premium, premium_plus]
 *           description: Subscription tier purchased
 *         billingCycle:
 *           type: string
 *           enum: [monthly, quarterly, yearly]
 *           description: Billing cycle
 *         priceCents:
 *           type: number
 *           description: Price in USD cents
 *         lnAmountSat:
 *           type: number
 *           description: Amount paid in satoshis
 *         status:
 *           type: string
 *           enum: [pending, expired, paid, sandbox]
 *           description: Payment status
 *         paid:
 *           type: number
 *           format: timestamp
 *           nullable: true
 *           description: Timestamp when payment was completed
 *         created:
 *           type: number
 *           format: timestamp
 *           description: Creation timestamp
 */
interface PaymentHistoryItemDto {
  id: string;
  tier: Tier;
  billingCycle: PaymentBillingCycle;
  priceCents: number;
  lnAmountSat: number;
  status: PaymentStatus;
  paid?: number;
  created: number;
}

const toPaymentHistoryItemDto = (payment: Payment, status: PaymentStatus): PaymentHistoryItemDto => ({
  id: payment.id,
  tier: payment.tier,
  billingCycle: payment.billingCycle,
  priceCents: payment.priceCents,
  lnAmountSat: payment.lnAmountSat,
  status,
  paid: payment.paid,
  created: payment.created,
});

/**
 * @openapi
 * /payment/history:
 *   get:
 *     operationId: "GetPaymentHistory"
 *     summary: Get authenticated user's payment history
 *     description: |
 *       Retrieve the payment history for the authenticated user.
 *       Returns only payments belonging to the authenticated user.
 *       Requires NIP-98 authentication.
 *     tags: [Payment]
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
 *         description: Maximum number of payments to return
 *     responses:
 *       200:
 *         description: Payment history retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/PaymentHistoryItem'
 *       401:
 *         description: Unauthorized - NIP-98 authentication required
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
router.get('/history', authUser, async (req: NIP98AuthenticatedRequest, res: Response) => {
  try {
    const pubkey = req.authenticatedPubkey;
    
    if (!pubkey) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

    const payments = await paymentRepository.getPaymentsByPubkey(pubkey, limit);

    // Convert payments to history DTOs with status calculation
    const paymentHistory = payments.map((payment: Payment) => {
      return toPaymentHistoryItemDto(payment, paymentStatus(payment));
    });

    logger.info(`Retrieved ${paymentHistory.length} payment history items for user ${pubkey.substring(0, 16)}...`);

    return res.json(paymentHistory);
  } catch (error) {
    logger.error('Error retrieving payment history:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
