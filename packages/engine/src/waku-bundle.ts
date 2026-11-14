// The late bundle of RAILGUN's broadcaster client (`loadWaku`): built with `wakuBundleOptions`, which
// takes the RAILGUN wallet, shared models and ethers from the engine document (`__enderModules`).
import { BroadcasterTransaction, WakuBroadcasterClient } from '@railgun-community/waku-broadcaster-client-web';

(globalThis as { __enderWaku?: unknown }).__enderWaku = { BroadcasterTransaction, WakuBroadcasterClient };
