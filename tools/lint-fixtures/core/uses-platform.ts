// expect: no-restricted-syntax
declare const Platform: { OS: string }; export const os = Platform.OS;
