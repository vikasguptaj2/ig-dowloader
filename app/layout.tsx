import type { Metadata, Viewport } from "next";
import "@fontsource/ia-writer-quattro/latin-400.css";
import "@fontsource/manrope/latin-400.css";
import "@fontsource/manrope/latin-700.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Instagram and Twitter Downloader",
  description: "A minimal downloader for public Instagram and Twitter media.",
  applicationName: "Instagram and Twitter Downloader",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [{ url: "/instagram-mark.svg", type: "image/svg+xml" }],
    apple: "/apple-touch-icon.png",
  },
  appleWebApp: {
    capable: true,
    title: "Instagram and Twitter Downloader",
    statusBarStyle: "default",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#fffefa",
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>
        {process.env.NODE_ENV !== "production" ? (
          <script
            dangerouslySetInnerHTML={{
              __html: `(function(){try{if(!("serviceWorker"in navigator))return;navigator.serviceWorker.getRegistrations().then(function(regs){var hadActive=regs.length>0;var hasController=Boolean(navigator.serviceWorker.controller);return Promise.all(regs.map(function(r){return r.unregister();})).then(function(){if("caches"in window){return caches.keys().then(function(keys){return Promise.all(keys.filter(function(k){return k.indexOf("download-images-shell-")===0||k.indexOf("downflow-shell-")===0;}).map(function(k){return caches.delete(k);}));});}}).then(function(){try{if(!hadActive&&!hasController){sessionStorage.removeItem("downflow:dev-sw-cleaned");return;}if(hasController&&!sessionStorage.getItem("downflow:dev-sw-cleaned")){sessionStorage.setItem("downflow:dev-sw-cleaned","1");location.reload();}}catch(_){}});});}catch(_){}})();`,
            }}
          />
        ) : null}
        {children}
      </body>
    </html>
  );
}
