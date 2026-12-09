import type { CourierProvider, CourierProviderId } from '../courier.types.js';
import { SteadfastProvider } from './steadfast.provider.js';
import { PathaoProvider } from './pathao.provider.js';
import { RedxProvider } from './redx.provider.js';

export { SteadfastProvider, PathaoProvider, RedxProvider };

export function createProviderRegistry(): Record<CourierProviderId, CourierProvider> {
  return {
    STEADFAST: new SteadfastProvider(),
    PATHAO: new PathaoProvider(),
    REDX: new RedxProvider(),
  };
}
