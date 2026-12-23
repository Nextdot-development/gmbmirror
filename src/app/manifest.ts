import type { MetadataRoute } from "next";
import { BRAND, BRAND_TITLE } from "@/lib/brand";

/** Web app manifest: the name shown when the site is added to a phone's home screen. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: BRAND_TITLE,
    short_name: BRAND.name,
    description: "Manage your Google Business Profile, customer reviews, posts and local growth in one place with AI-powered assistance.",
    start_url: "/app",
    display: "standalone",
    background_color: "#f5f8ff",
    theme_color: "#ffffff",
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
