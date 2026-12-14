// FINDING (step 0.1): app-sdk (crypto/hashes.js keccak256) and wallet-sdk
// (wallet/keyring.js, messaging/resolveActiveSubCardTargets.js) call Node's
// `Buffer` in code that also ships to browsers. Browsers (and Metro) have no
// global Buffer, so setupWallet throws "Buffer is not defined". The SDK should
// drop Buffer; until then the host app has to polyfill it, first thing.
import { Buffer } from 'buffer';
if (typeof globalThis.Buffer === 'undefined') globalThis.Buffer = Buffer;
