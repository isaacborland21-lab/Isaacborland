import type { MetadataRoute } from "next";

// The site is private (invite-only), so ask search engines not to index any of it. The one exception lets Google My Maps
// fetch the signed sidewalk photo links in its map file (those answer "noindex", so they stay out of search).
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", allow: "/api/sidewalks/mymaps/photo/", disallow: "/" } };
}
