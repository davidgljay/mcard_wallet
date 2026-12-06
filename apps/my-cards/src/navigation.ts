import { useRouter, type Href } from "expo-router";

/**
 * Back for screens drawn with our own header. Goes back when there is history; a screen opened from a deep link
 * has none, so it falls back to `fallback` (My Cards) instead of doing nothing. No platform code: the native stack
 * gives iOS swipe-back and Android hardware back, and on web every screen is a route so the browser's back button works.
 */
export function useBack(fallback: Href = "/") {
  const router = useRouter();
  return () => {
    if (router.canGoBack()) router.back();
    else router.replace(fallback);
  };
}
