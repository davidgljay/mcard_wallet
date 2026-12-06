// expect: no-restricted-syntax
import * as RN from 'react-native'; export const p = RN.Platform.select({ ios: 1, default: 2 });
