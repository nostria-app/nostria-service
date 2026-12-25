import { AppleIapVerifier } from './AppleIapVerifier';

jest.mock('jose', () => ({
  importPKCS8: jest.fn(),
  SignJWT: class {
    setProtectedHeader(): this { return this; }
    setIssuer(): this { return this; }
    setIssuedAt(): this { return this; }
    setExpirationTime(): this { return this; }
    setAudience(): this { return this; }
    sign(): string { return 'mock-token'; }
  },
}));

function transaction(environment: string): string {
  const payload = {
    transactionId: '123', productId: 'nostria_basic_monthly', bundleId: 'app.nostria',
    purchaseDate: Date.now(), environment,
  };
  return 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.signature';
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env, APPLE_IAP_ENVIRONMENT: 'auto', APPLE_IAP_ALLOW_UNVERIFIED_DECODE: 'false',
    APPLE_IAP_BUNDLE_ID: 'app.nostria', APPLE_IAP_ISSUER_ID: 'issuer',
    APPLE_IAP_KEY_ID: 'id', APPLE_IAP_PRIVATE_KEY: 'mock',
  });
});

afterEach(() => jest.restoreAllMocks());

it.each([401, 404])('checks the sandbox after a production %i and trusts only the API result', async status => {
  const fetch = jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(Response.json({ signedTransactionInfo: transaction('Sandbox') }));
  const result = await new AppleIapVerifier().verify(transaction('Production'));
  expect(result.environment).toBe('Sandbox');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.storekit.apple.com/inApps/v1/transactions/123',
    'https://api.storekit-sandbox.apple.com/inApps/v1/transactions/123',
  ]);
});

it('never accepts a production response from the sandbox host', async () => {
  jest.spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ signedTransactionInfo: transaction('Production') }));
  await expect(new AppleIapVerifier().verify('123')).rejects.toThrow('Unexpected App Store');
});

it('respects production-only configuration even before release', async () => {
  process.env.APPLE_IAP_ENVIRONMENT = 'production';
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));
  await expect(new AppleIapVerifier().verify(transaction('Sandbox'))).rejects.toThrow('401');
  expect(fetch).toHaveBeenCalledTimes(1);
});
