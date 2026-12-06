import { ScrollViewStyleReset, useServerDocumentContext } from "expo-router/html";
import type { PropsWithChildren } from "react";
import { tokens } from "@mcard/ui";
import { fontFaceCss, preloadUrls } from "../src/web-fonts";

// Static HTML root for the web export (runs at build time only).
// The page background comes from the theme so there is no white flash before the app paints.
const backgroundCss =
  `html,body{background-color:${tokens.color.light.bg}}` +
  `@media (prefers-color-scheme:dark){html,body{background-color:${tokens.color.dark.bg}}}`;

export default function Root({ children }: PropsWithChildren) {
  // Expo Router hands the generated head nodes (react-native-web styles, CSS, favicon) and the body nodes
  // (JS bundles) to the root through this context; a custom root must render them or the page ships unstyled
  // and without scripts.
  const { bodyAttributes, bodyNodes, htmlAttributes, headNodes } = useServerDocumentContext();
  return (
    <html lang="en" {...htmlAttributes}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        <meta name="color-scheme" content="light dark" />
        {preloadUrls.map((href) => (
          <link key={href} rel="preload" href={href} as="font" type="font/woff2" crossOrigin="anonymous" />
        ))}
        <style dangerouslySetInnerHTML={{ __html: fontFaceCss }} />
        <ScrollViewStyleReset />
        <style dangerouslySetInnerHTML={{ __html: backgroundCss }} />
        {headNodes}
      </head>
      <body {...bodyAttributes}>
        {children}
        {bodyNodes}
      </body>
    </html>
  );
}
