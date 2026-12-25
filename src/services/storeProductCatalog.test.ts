import { getStoreProduct, resolvePriceCents } from './storeProductCatalog';

describe('storeProductCatalog', () => {
  it('resolves primary App Store premium monthly product', () => {
    const product = getStoreProduct('nostria_premium_monthly');
    expect(product).toBeDefined();
    expect(product?.tier).toBe('premium');
    expect(product?.billingCycle).toBe('monthly');
    expect(resolvePriceCents(product!, 'app-store')).toBe(999);
  });

  it.each([
    ['nostria_basic_monthly', 499, 500],
    ['nostria_premium_plus_monthly', 4499, 4500],
  ] as const)('keeps the App Store price for %s separate from Play', (id, apple, play) => {
    const product = getStoreProduct(id)!;
    expect(resolvePriceCents(product, 'app-store')).toBe(apple);
    expect(resolvePriceCents(product, 'play-store')).toBe(play);
  });

  it('returns undefined for unknown product ids', () => {
    expect(getStoreProduct('not_a_real_sku')).toBeUndefined();
  });

  it('maps username one-time product to premium yearly', () => {
    const product = getStoreProduct('username');
    expect(product?.kind).toBe('one_time');
    expect(product?.tier).toBe('premium');
    expect(product?.billingCycle).toBe('yearly');
  });
});
